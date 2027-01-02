import { isDeepStrictEqual } from 'node:util';
import type { TimelineRunEntry } from '@openkit/app-api-schemas';
import {
  ActionIdSchema,
  CatalogScopeSchema,
  ConnectorDigestSchema,
  ConnectorIdSchema,
} from '@openkit/config-schema/action-declaration';
import {
  WorkspaceMcpServerIdSchema,
  WorkspaceMcpToolNameSchema,
} from '@openkit/config-schema/mcp-credentials';
import {
  type ActorRef,
  ActorRefSchema,
  type AuditEvent,
  allocateEntityId,
  type CapabilityCall,
  CapabilityCallExtensionsSchema,
  CapabilityCallSchema,
  CapabilityCallStatusSchema,
  canonicalJsonText,
  DelegatedBySchema,
  type GatewayRouteLineageEntry,
  GatewayRouteLineageEntrySchema,
  type Item,
  type ReasoningEffort,
  RequestIdSchema,
  readRetainedV1,
  responsibleUserIdForActor,
  type ServerUsageRecord,
  ServerUsageRecordSchema,
  SystemPromptDigestSchema,
  type UsageRecord,
  UsageRecordSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { MAX_WORKER_RAW_OUTPUT_BYTES } from '@openkit/worker-protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  ACTION_APPROVAL_NAMESPACES,
  actionApprovalIds,
  externalWriteOwner,
} from '../history/action-request.js';
import { decodeStoredItem, readStoredItem } from '../history/history-events.js';
import { putItems, sealInterruptedItem } from '../history/history-items.js';
import { readThreadRow, readTurnRow } from '../history/history-records.js';
import { retainedItemState } from '../history/retained-work-items-v1.js';
import { type ShownCall, serverCallItem, serverCallItemId } from '../history/server-call-item.js';
import { OperationError } from '../operation-error-core.js';
import {
  type PreparedControlPermissionDecision,
  PreparedControlPermissionDecisionSchema,
  recordProductPermissionDecisionInTx,
} from '../policy/policy-storage.js';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import { contentMount } from '../storage/content-body.js';
import { WorkerCapabilityMcpToolSchema } from '../storage/control-store-input.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { CapabilityCallFamily } from '../storage/schema/index.js';
import {
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  CORE_CALLER,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';

export { MAX_WORKER_RAW_OUTPUT_BYTES } from '@openkit/worker-protocol';

const WORKER_RAW_OUTPUT_NAMESPACE = 'openkit.worker/rawOutput';
const WORKER_RAW_OUTPUT_EXTENSION_BYTES = 1024 * 1024;
const WORKER_RAW_OUTPUT_POSITION_BYTES = 262_144;

/** Extension key storing the unified receipt of an external MCP Action write inside `capability_calls.extensions_json`. */
export const ACTION_RECEIPT_EXTENSION_KEY = 'openkit.action/receipt' as const;
/** Maximum UTF-8 serialized bytes kept for an external MCP Action write result inside the receipt. */
export const ACTION_RECEIPT_RESULT_MAX_BYTES = 16 * 1024;
/** Capability family for bound Administration Policy proposal tool calls. */
export const ADMINISTRATION_POLICY_PROPOSE_FAMILY = 'workspace' as const;
/** Capability and operation identifier for bound Administration Policy proposal tool calls. */
export const ADMINISTRATION_POLICY_PROPOSE_TOOL = 'administration.configuration.propose' as const;

const INVOCATION_INPUT_HASH_REGEX = /^sha256:[0-9a-f]{64}$/;

/** Pins belong in the closed target so readers that cannot check them refuse the target. */
const receiptPins = {
  version: ConnectorDigestSchema.optional(),
  bindingRevision: z.int().nonnegative().optional(),
};
export const ActionReceiptTargetKeySchema = z.discriminatedUnion('origin', [
  z.strictObject({
    ...receiptPins,
    origin: z.literal('mcp'),
    scope: CatalogScopeSchema,
    serverId: WorkspaceMcpServerIdSchema,
    toolName: WorkspaceMcpToolNameSchema,
  }),
  z.strictObject({
    ...receiptPins,
    origin: z.literal('connector'),
    scope: CatalogScopeSchema,
    entryId: ConnectorIdSchema,
    actionId: ActionIdSchema,
  }),
]);

function checkActionReceiptResultInvariants(
  receipt: {
    targetKey: z.infer<typeof ActionReceiptTargetKeySchema>;
    readonly result?: unknown;
    readonly resultOmitted?: true | undefined;
    readonly resultOmittedReason?: 'result_too_large' | undefined;
  },
  context: z.RefinementCtx
): void {
  if (
    (receipt.targetKey.version === undefined) !==
      (receipt.targetKey.bindingRevision === undefined) ||
    (receipt.targetKey.origin === 'connector' && receipt.targetKey.version === undefined)
  ) {
    context.addIssue({ code: 'custom', message: 'Incomplete external Action binding evidence.' });
  }
  if (receipt.result !== undefined && receipt.resultOmitted) {
    context.addIssue({
      code: 'custom',
      message: 'Action receipt cannot carry both result and resultOmitted.',
    });
  }
  if ((receipt.resultOmitted === true) !== (receipt.resultOmittedReason === 'result_too_large')) {
    context.addIssue({
      code: 'custom',
      message: 'Action receipt resultOmitted requires resultOmittedReason.',
    });
  }
}

/** Write-time schema for `capability_calls.extensions_json['openkit.action/receipt']` (strict, enforces 16 KiB limit). */
export const ActionReceiptExtensionSchema = z
  .strictObject({
    actorRef: ActorRefSchema,
    argumentsDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    targetKey: ActionReceiptTargetKeySchema,
    result: z.json().optional(),
    resultOmitted: z.literal(true).optional(),
    resultOmittedReason: z.literal('result_too_large').optional(),
  })
  .superRefine((receipt, context) => {
    checkActionReceiptResultInvariants(receipt, context);
    if (receipt.targetKey.version === undefined && receipt.targetKey.origin === 'mcp')
      context.addIssue({
        code: 'custom',
        message: 'New MCP Action receipts require binding evidence.',
      });
    if (
      receipt.result !== undefined &&
      Buffer.byteLength(JSON.stringify(receipt.result), 'utf8') > ACTION_RECEIPT_RESULT_MAX_BYTES
    ) {
      context.addIssue({
        code: 'custom',
        message: `Action receipt result exceeds the ${ACTION_RECEIPT_RESULT_MAX_BYTES} byte stored limit.`,
      });
    }
  });
export type ActionReceiptExtension = z.infer<typeof ActionReceiptExtensionSchema>;

/** Stored reader for `openkit.action/receipt`: ignores additive members, refuses missing/wrong known fields, no write-time byte cap. */
const ActionReceiptExtensionReaderSchema = z
  .object({
    actorRef: ActorRefSchema,
    argumentsDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    targetKey: ActionReceiptTargetKeySchema,
    // Do not strip an unsupported authority-bearing layout into a pinless legacy record.
    version: z.never().optional(),
    bindingRevision: z.never().optional(),
    result: z.json().optional(),
    resultOmitted: z.literal(true).optional(),
    resultOmittedReason: z.literal('result_too_large').optional(),
  })
  .strip()
  .superRefine((receipt, context) => {
    checkActionReceiptResultInvariants(receipt, context);
  });

/**
 * Single owner validation entry point for `openkit.action/receipt`.
 * Enforces strict shape and the 16 KiB result limit on write; ignores additive fields and omits the byte limit on read.
 */
export function validateActionReceiptExtension(
  value: unknown,
  mode: 'write' | 'read'
): ActionReceiptExtension {
  return mode === 'write'
    ? ActionReceiptExtensionSchema.parse(value)
    : ActionReceiptExtensionReaderSchema.parse(value);
}

/** Private canonical proof; absent legacy proof is unknown, never a zero measurement. */
export const WorkerRawOutputStateSchema = z
  .object({
    byteLength: z.number().int().nonnegative().safe(),
    coverage: z.enum(['pending', 'complete', 'unavailable']),
    positions: z.record(z.string().regex(/^[a-f0-9]{64}$/), z.number().int().positive().safe()),
  })
  .strict()
  .superRefine((state, context) => {
    if (
      Object.values(state.positions).reduce((sum, value) => sum + value, 0) !== state.byteLength ||
      Buffer.byteLength(JSON.stringify(state.positions)) > WORKER_RAW_OUTPUT_POSITION_BYTES
    )
      context.addIssue({ code: 'custom', message: 'Raw output aggregate and positions disagree.' });
  });

/** Existing call attribution, without a dependency on disposable Turn checkpoints. */
export interface WorkerRawOutputScope {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

/** Existing source identity and byte positions for raw Worker model output accounting. */
export interface WorkerRawOutputPosition {
  readonly attemptId: string;
  readonly partId: number;
  readonly field: 'text' | 'tool-arguments' | 'reasoning';
  readonly fromBytePosition: number;
  readonly bytePosition: number;
}

/** Missing or contradictory authority cannot prove output coverage. */
export class WorkerRawOutputAuthorityError extends Error {
  constructor(options?: ErrorOptions) {
    super('Worker raw output accounting requires recovery.', options);
  }
}

/** Exhaustion is durable; canonical budget_exhausted still requires the native stop owner. */
export class WorkerRawOutputBudgetExceededError extends Error {
  constructor(options?: ErrorOptions) {
    super('The Worker raw model output budget is exhausted.', options);
  }
}

/** First final admission waits while a source can still emit measured fields. */
export class WorkerRawOutputPendingError extends Error {
  constructor(options?: ErrorOptions) {
    super('Worker inference is still settling.', options);
  }
}

/** Applies the closed source-position predicate to observations and coalesced watermarks. */
export function assertWorkerRawOutputPosition(position: WorkerRawOutputPosition): void {
  if (
    typeof position.attemptId !== 'string' ||
    !position.attemptId ||
    position.attemptId.length > 4096 ||
    !Number.isSafeInteger(position.partId) ||
    position.partId < 0 ||
    !Number.isSafeInteger(position.fromBytePosition) ||
    position.fromBytePosition < 0 ||
    !Number.isSafeInteger(position.bytePosition) ||
    position.bytePosition < position.fromBytePosition ||
    !['text', 'tool-arguments', 'reasoning'].includes(position.field)
  )
    throw new WorkerRawOutputAuthorityError();
}

const TRACKING_SNAPSHOT_RETENTION = 8;

const CODEX_RESET_ACTIONS = [
  'provider_subscription.reset.manual',
  'provider_subscription.reset.weekly',
  'provider_subscription.reset.expiring',
] as const;

/** Storage-scope owner passed to Gateway off-Main capability/usage functions. */
export type CapabilityLedgerOwner =
  | { readonly scope: 'workspace'; readonly dataRoot: string; readonly workspaceId: string }
  | { readonly scope: 'core'; readonly dataRoot: string };

/** Raw SQLite row layout for `capability_calls`. */
export interface CapabilityCallRow {
  /** Workspace only. Both columns are absent from Core and from sanitized exports. */
  step_ordinal?: number | null;
  invocation_input_hash?: string | null;
  schema_version: number;
  call_id: string;
  workspace_id: string | null;
  thread_id: string | null;
  turn_id: string | null;
  item_id: string | null;
  agent_id: string | null;
  launch_id: string | null;
  package_snapshot_id: string | null;
  schema_snapshot_id: string | null;
  runtime_origin_ref: string | null;
  runtime_cache_lineage_ref: string | null;
  request_id: string | null;
  source_ids_json: string;
  capability_id: string;
  family: string;
  operation: string;
  summary: string | null;
  provider_ref: string | null;
  service_ref: string | null;
  redaction_class: string;
  status: string;
  error_code: string | null;
  started_at: string | null;
  completed_at: string | null;
  system_prompt_digest: string | null;
  policy_snapshot_id?: string | null;
  admission_decision_id?: string | null;
  extensions_json: string | null;
}

/**
 * Exactly-one-branch admission proof attached to an admitted governed capability call (S3 §§4.4, 5.1).
 * A routine baseline allow carries only `policySnapshotId` + `enforcementPoint`; any governed
 * decision (authored rule, finite use, approval, delegation, denial, repair) carries only its
 * exact `admissionDecisionId`. Never both.
 */
export type CapabilityCallAdmissionProof =
  | {
      readonly kind: 'baseline';
      readonly policySnapshotId: string;
      readonly enforcementPoint: string;
    }
  | {
      readonly kind: 'decision';
      readonly admissionDecisionId: string;
    };

/** Result of `readCapabilityAdmissionProofInTx` (`readAdmission`, S3 §§4.4, 5.1). */
export type CapabilityAdmissionProofRead =
  | {
      readonly kind: 'baseline';
      readonly callId: string;
      readonly family: CapabilityCallFamily;
      readonly operation: string;
      readonly capabilityId: string;
      readonly providerRef: string | null;
      readonly serviceRef: string | null;
      readonly status: string;
      readonly policySnapshotId: string;
      readonly enforcementPoint: string | null;
      readonly auditEventId: string;
      readonly actor: AuditEvent['actor'];
      readonly delegatedBy?: AuditEvent['delegatedBy'];
      readonly requestId: string | null;
      readonly occurredAt: string;
    }
  | {
      readonly kind: 'decision';
      readonly callId: string;
      readonly family: CapabilityCallFamily;
      readonly operation: string;
      readonly capabilityId: string;
      readonly providerRef: string | null;
      readonly serviceRef: string | null;
      readonly status: string;
      readonly admissionDecisionId: string;
      readonly decisionPresent: boolean;
      readonly decisionResult: string | null;
      readonly auditEventId: string | null;
      readonly actor: AuditEvent['actor'];
      readonly delegatedBy?: AuditEvent['delegatedBy'];
      readonly requestId: string | null;
      readonly occurredAt: string | null;
    }
  | {
      readonly kind: 'missing';
      readonly callId: string;
      readonly reason: 'call-not-found' | 'conflicting-proof' | 'no-proof' | 'missing-admit-audit';
    };

const ADMISSION_PROOF_EXTENSION_KEY = 'openkit.admission/proof' as const;

const AdmissionProofExtensionSchema = z
  .object({
    policySnapshotId: z.string().min(1),
    enforcementPoint: z.string().min(1),
  })
  .strict();

function hasCapabilityAdmissionProofColumnsInTx(tx: StorageReadTx): boolean {
  const row = tx.get<{ readonly count: number }>(
    `SELECT count(*) AS count FROM pragma_table_info('capability_calls')
     WHERE name IN ('policy_snapshot_id', 'admission_decision_id')`
  );
  return row?.count === 2;
}

/** Returns true when `call_route_entries` table exists in this database. */
export function hasCallRouteEntriesTableInTx(tx: StorageReadTx): boolean {
  return (
    tx.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'call_route_entries'`) !==
    undefined
  );
}

/** Storage/export-only validation preserves other canonical namespaces; live projections strip them. */
export const CanonicalCapabilityCallExtensionsSchema = CapabilityCallExtensionsSchema.extend({
  'openkit.worker/rawOutput': WorkerRawOutputStateSchema.optional(),
  [ADMISSION_PROOF_EXTENSION_KEY]: AdmissionProofExtensionSchema.optional(),
}).catchall(z.unknown());

/** Exportable capability call ledger record. */
export interface CapabilityCallLedgerRecord extends CapabilityCall {
  /** Proved no-contact refusal from a retained submission decision; absence means unknown here. */
  upstreamContacted?: false;
  /** Canonical optional content for storage and archives, never a live protocol projection. */
  extensions?: z.infer<typeof CanonicalCapabilityCallExtensionsSchema> | undefined;
  /** Capability family used by gateway dispatch and idempotency. */
  family: CapabilityCallFamily;
  /** Gateway operation used by idempotency. */
  operation: string;
  /** Redacted provider reference. */
  providerRef: string | null;
  /** Redacted service reference. */
  serviceRef: string | null;
  /** Redaction class applied by the producer. */
  redactionClass: string;
}

/** Gateway call context accepted by the shared capability usage ledger. */
export interface GatewayCallContext {
  workspaceId: string;
  authorityActor: ActorRef | null;
  delegatedBy?: AuditEvent['delegatedBy'];
  authentication?: AuditEvent['authentication'];
  threadId?: string | null;
  turnId?: string | null;
  itemId?: string | null;
  agentId?: string | null;
  launchId?: string | null;
  packageSnapshotId?: string | null;
  schemaSnapshotId?: string | null;
  runtimeOriginRef?: string | null;
  runtimeCacheLineageRef?: string | null;
  requestId?: string | null;
  sourceIds?: readonly string[];
  family: CapabilityCallFamily;
  operation: string;
  capabilityId: string;
  summary?: string | null;
  providerRef?: string | null;
  serviceRef?: string | null;
  redactionClass: string;
}

/** Server attribution has no Workspace identity; Core database supplies the unique owner. */
export interface ServerGatewayCallContext extends Omit<GatewayCallContext, 'workspaceId'> {
  readonly owner: { readonly kind: 'server' };
  readonly workspaceId?: never;
}

/** Started capability call summary returned to producers. */
export interface StartedCapabilityCall<
  C extends GatewayCallContext | ServerGatewayCallContext = GatewayCallContext,
> {
  id: string;
  inserted: boolean;
  context: C;
  /** How a call that an earlier start recorded already ended. */
  ended?: { readonly status: string; readonly errorCode: string | null };
}

/** Usage measurement input linked to one call. */
export interface UsageMeasurementInput {
  usageId?: string | undefined;
  category: UsageRecord['category'];
  unit: UsageRecord['unit'];
  quantity: number;
  modelId?: string | null | undefined;
  providerModel?: string | null | undefined;
  providerRef?: string | null | undefined;
  source?: string | null | undefined;
}

/** Trusted command lineage for audit only, separate from capability-call idempotency. */
export interface CapabilityAuditLineage {
  readonly commandRequestId: string;
}

/** Latest current-session LLM usage joined to a family=llm capability call. */
export interface CurrentLaunchLlmUsage {
  readonly capabilityCallId: string;
  readonly modelId: string;
  readonly recordedAt: string;
  readonly turnId: string;
}

/** Frozen v1 retained Tool meaning; current catalog admission cannot reinterpret captured schemas. */
export const StoredMcpToolV1Schema = z.object({
  name: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => value === value.trim(), 'MCP tool names must not have outer whitespace.'),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
});

/** Product-safe MCP tool schema snapshot retained for workspace export and import. */
export interface ExportableMcpToolSchemaSnapshot {
  readonly capturedAt: string;
  readonly catalogEntryId: string;
  readonly contentDigest: string;
  readonly schemaSnapshotId: string;
  readonly serverVersion: string | null;
  readonly source: 'aep' | 'live';
  readonly sourceRef: string | null;
  readonly toolsJson?: string | undefined;
  readonly tools: z.infer<typeof WorkerCapabilityMcpToolSchema>[];
  readonly workspaceId: string;
}

/** Observed and approved MCP tool definition state for one catalog entry. */
export interface McpToolDefinitionAdmission {
  readonly schemaSnapshotId: string;
  readonly contentDigest: string;
  readonly tools: z.infer<typeof StoredMcpToolV1Schema>[];
  readonly capturedAt: string;
  readonly serverVersion: string | null;
  readonly approvedSchemaDigest: string | null;
  readonly approvedTools: z.infer<typeof StoredMcpToolV1Schema>[] | null;
}

/** Prior Codex reset audit row read from Core DB off Main. */
export interface CodexResetAuditRow {
  readonly sequence: number;
  readonly requestId: string;
  readonly resource: string;
  readonly action: string;
  readonly outcome: string;
  readonly errorCode: string | null;
}

/** Result of off-Main subscription reset audit inspection. */
export interface CodexResetAuditCheckResult {
  readonly prior: CodexResetAuditRow | null;
  readonly replaced: boolean;
  readonly pendingRequestId: string | null;
  readonly previousWindowExists: boolean;
}

/** Durable status allowed on a bound Administration Policy proposal tool call. */
export type AdministrationToolCallStatus = Exclude<CapabilityCall['status'], 'queued'>;

/** Terminal status allowed when settling a bound Administration Policy proposal tool call. */
export type AdministrationToolCallTerminalStatus = Exclude<AdministrationToolCallStatus, 'running'>;

/** Verified bound Administration Tool call record with its paired Audit attribution. */
export interface BoundAdministrationToolCall {
  readonly callId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly requestId: string;
  readonly stepOrdinal: number;
  readonly invocationInputHash: string;
  readonly family: typeof ADMINISTRATION_POLICY_PROPOSE_FAMILY;
  readonly capabilityId: typeof ADMINISTRATION_POLICY_PROPOSE_TOOL;
  readonly operation: typeof ADMINISTRATION_POLICY_PROPOSE_TOOL;
  readonly status: AdministrationToolCallStatus;
  readonly errorCode: string | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly agentId: string | null;
  readonly summary: string | null;
  readonly redactionClass: string;
  readonly admitAuditEventId: string;
  readonly authorityActor: ActorRef;
  readonly delegatedBy?: AuditEvent['delegatedBy'];
  readonly authentication?: AuditEvent['authentication'];
  readonly finishAuditEventId: string | null;
  readonly finishAuditOutcome: AuditEvent['outcome'] | null;
}

/** Input for freshly admitting one bound Administration Tool call inside a Workspace transaction. */
export interface AdmitBoundAdministrationToolCallInput {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly stepOrdinal: number;
  readonly requestId: string;
  readonly invocationInputHash: string;
  readonly authorityActor: ActorRef;
  readonly delegatedBy?: AuditEvent['delegatedBy'];
  readonly authentication?: AuditEvent['authentication'];
  readonly agentId?: string | null | undefined;
  readonly callId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly summary?: string | null | undefined;
  readonly redactionClass?: string | undefined;
  readonly decision?: PreparedControlPermissionDecision | undefined;
  readonly admissionProof?: CapabilityCallAdmissionProof | undefined;
  readonly auditLineage?: CapabilityAuditLineage | undefined;
  readonly now?: string | undefined;
}

/** Result returned only when a bound Administration Tool call was freshly inserted in this tx. */
export interface AdmittedBoundAdministrationToolCall {
  readonly inserted: true;
  readonly call: BoundAdministrationToolCall;
}

/** Query for verifying an existing bound Administration Tool call and its Audit evidence. */
export interface VerifyBoundAdministrationToolCallQuery {
  readonly workspaceId: string;
  readonly callId: string;
  readonly threadId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly stepOrdinal?: number | undefined;
  readonly invocationInputHash?: string | undefined;
  readonly authorityActor?: ActorRef | undefined;
  readonly agentId?: string | null | undefined;
  readonly expectedStatus?:
    | AdministrationToolCallStatus
    | 'terminal'
    | readonly AdministrationToolCallStatus[]
    | undefined;
}

/** Query for classifying a bound Administration Tool call on recovery or duplicate inspection. */
export interface InspectBoundAdministrationToolCallQuery {
  readonly workspaceId: string;
  readonly turnId: string;
  readonly stepOrdinal: number;
  readonly requestId: string;
  readonly callId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly invocationInputHash?: string | undefined;
  readonly authorityActor?: ActorRef | undefined;
  readonly agentId?: string | null | undefined;
}

/** Structural or Audit integrity failure on a bound Administration Tool call. */
export type BoundAdministrationToolCallDamageReason =
  | 'legacy-unbound-collision'
  | 'damaged-call-record'
  | 'missing-admit-audit'
  | 'contradictory-admit-audit'
  | 'missing-finish-audit'
  | 'contradictory-finish-audit';

/** Recovery-precedence classification of an inspected bound Administration Tool call. */
export type BoundAdministrationToolCallInspection =
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'matched';
      readonly call: BoundAdministrationToolCall;
      readonly terminal: true;
    }
  | {
      readonly kind: 'conflict';
      readonly call: BoundAdministrationToolCall;
      readonly mismatch:
        | 'call-id'
        | 'thread-id'
        | 'turn-id'
        | 'step-ordinal'
        | 'request-id'
        | 'invocation-input-hash'
        | 'authority-actor'
        | 'agent-id';
    }
  | {
      readonly kind: 'recovery_required';
      readonly reason:
        | 'multiple-matching-calls'
        | BoundAdministrationToolCallDamageReason
        | 'running-unsettled'
        | 'uncertain-outcome';
      readonly callId?: string | undefined;
      readonly call?: BoundAdministrationToolCall | undefined;
    };

/** Input for conditionally settling one verified running bound Administration Tool call. */
export interface FinishBoundAdministrationToolCallInput {
  readonly workspaceId: string;
  readonly callId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly requestId: string;
  readonly stepOrdinal: number;
  readonly invocationInputHash: string;
  readonly authorityActor?: ActorRef | undefined;
  readonly status: AdministrationToolCallTerminalStatus;
  readonly errorCode?: string | null | undefined;
  readonly summary?: string | null | undefined;
  readonly now?: string | undefined;
}

const CapabilityFamilySchema = z.enum([
  'llm',
  'mcp',
  'network',
  'tool',
  'storage',
  'system',
  'workspace',
]);

const TerminalStatusSchema = z.enum([
  'succeeded',
  'failed',
  'denied',
  'aborted',
  'interrupted',
  'timed-out',
  'unknown',
]);

const UsageMeasurementInputSchema = z
  .object({
    usageId: z.string().min(1).optional(),
    category: UsageRecordSchema.shape.category,
    unit: UsageRecordSchema.shape.unit,
    quantity: UsageRecordSchema.shape.quantity,
    modelId: z.string().min(1).nullable().optional(),
    providerModel: z.string().min(1).nullable().optional(),
    providerRef: z.string().min(1).nullable().optional(),
    source: z.string().min(1).nullable().optional(),
  })
  .strict();

const AuditLineageSchema = z.object({ commandRequestId: z.string().min(1) }).strict();

const CallContextInputSchema = z
  .object({
    workspaceId: z.string().min(1).optional(),
    owner: z
      .object({ kind: z.literal('server') })
      .strict()
      .optional(),
    authorityActor: z.unknown().nullable().optional(),
    delegatedBy: DelegatedBySchema.optional(),
    authentication: z.unknown().optional(),
    threadId: z.string().nullable().optional(),
    turnId: z.string().nullable().optional(),
    itemId: z.string().nullable().optional(),
    agentId: z.string().nullable().optional(),
    launchId: z.string().nullable().optional(),
    packageSnapshotId: z.string().nullable().optional(),
    schemaSnapshotId: z.string().nullable().optional(),
    runtimeOriginRef: z.string().nullable().optional(),
    runtimeCacheLineageRef: z.string().nullable().optional(),
    requestId: z.string().nullable().optional(),
    sourceIds: z.array(z.string()).optional(),
    family: CapabilityFamilySchema,
    operation: z.string().min(1),
    capabilityId: z.string().min(1),
    summary: z.string().nullable().optional(),
    providerRef: z.string().nullable().optional(),
    serviceRef: z.string().nullable().optional(),
    redactionClass: z.string().min(1),
  })
  .strict();

const ScopeTargetSchema = z
  .object({
    scope: z.enum(['core', 'workspace']),
    workspaceId: z.string().min(1).optional(),
  })
  .strict();

const CapabilityCallAdmissionProofSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('baseline'),
      policySnapshotId: z.string().min(1),
      enforcementPoint: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('decision'),
      admissionDecisionId: z.string().min(1),
    })
    .strict(),
]);

const CallStartInputSchema = ScopeTargetSchema.extend({
  callId: z.string().min(1).optional(),
  context: CallContextInputSchema,
  decision: PreparedControlPermissionDecisionSchema.optional(),
  admissionProof: CapabilityCallAdmissionProofSchema.optional(),
  requireAdmissionProof: z.boolean().optional(),
  auditLineage: AuditLineageSchema.optional(),
  systemPromptDigest: z.string().min(1).optional(),
  initializeRaw: z.boolean().optional(),
  actionApprovalId: z.string().min(1).optional(),
  actionSummary: z.string().min(1).max(2048).optional(),
  actionReceipt: ActionReceiptExtensionSchema.optional(),
  now: z.string().min(1).optional(),
}).strict();

const AdmissionProofReadInputSchema = ScopeTargetSchema.extend({
  callId: z.string().min(1),
}).strict();

const CallFinishInputSchema = ScopeTargetSchema.extend({
  callId: z.string().min(1),
  status: TerminalStatusSchema,
  errorCode: z.string().nullable().optional(),
  upstreamHttpStatus: z.number().int().optional(),
  refusedResultBytes: z.number().int().nonnegative().optional(),
  deliveredKnowledgeAnswer: z.string().optional(),
  actionReceipt: ActionReceiptExtensionSchema.optional(),
  /** The definitions that the call used, when they were read after its start. */
  schemaSnapshotId: z.string().min(1).optional(),
  auditLineage: AuditLineageSchema.optional(),
  clearItem: z.boolean().optional(),
  /** What the Thread may show of a call to a tool server of the team. */
  shown: z
    .strictObject({
      arguments: z.record(z.string(), z.unknown()).nullable(),
      result: z.string().nullable(),
      error: z.string().min(1).nullable(),
    })
    .optional(),
  usage: z
    .object({
      call: z
        .object({
          id: z.string().min(1),
          inserted: z.boolean(),
          context: CallContextInputSchema,
        })
        .strict(),
      records: z.array(UsageMeasurementInputSchema),
      auditLineage: AuditLineageSchema.optional(),
      now: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
  now: z.string().min(1).optional(),
}).strict();

const CallStampSchemaInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    callId: z.string().min(1),
    schemaSnapshotId: z.string().min(1),
  })
  .strict();

const CallStampSystemPromptInputSchema = ScopeTargetSchema.extend({
  callId: z.string().min(1),
  systemPromptDigest: z.string().min(1),
}).strict();

const CallWriteRouteLineageInputSchema = ScopeTargetSchema.extend({
  callId: z.string().min(1),
  logicalModelId: z.string().min(1),
  entry: GatewayRouteLineageEntrySchema,
  entryIndex: z.number().int().nonnegative().optional(),
}).strict();

const CallRecoverRunningInputSchema = ScopeTargetSchema.extend({
  now: z.string().min(1).optional(),
}).strict();

const UsageRecordInputSchema = ScopeTargetSchema.extend({
  call: z
    .object({
      id: z.string().min(1),
      inserted: z.boolean(),
      context: CallContextInputSchema,
    })
    .strict(),
  records: z.array(UsageMeasurementInputSchema),
  auditLineage: AuditLineageSchema.optional(),
  now: z.string().min(1).optional(),
}).strict();

const CallListInputSchema = ScopeTargetSchema.extend({
  caller: z.unknown(),
  selection: z.enum(['all', 'unsettled']).optional(),
  threadId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
  family: CapabilityFamilySchema.optional(),
  filterVisibleThreads: z.boolean().optional(),
}).strict();

const UsageListInputSchema = ScopeTargetSchema.extend({
  caller: z.unknown(),
  filterVisibleThreads: z.boolean().optional(),
}).strict();

const UsagePageInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    caller: z.unknown(),
    filter: z
      .object({
        turnId: z.string().min(1).optional(),
        itemId: z.string().min(1).optional(),
        capabilityCallId: z.string().min(1).optional(),
      })
      .strict(),
    callsAfter: z
      .object({ startedAt: z.string(), id: z.string().min(1) })
      .strict()
      .nullable()
      .optional(),
    usageAfter: z
      .object({ recordedAt: z.string(), id: z.string().min(1) })
      .strict()
      .nullable()
      .optional(),
    limit: z.number().int().positive().optional(),
  })
  .strict();

/** One paged Workspace slice of capability calls and usage records, already Thread-filtered off Main. */
export interface UsageEvidencePage {
  readonly capabilityCalls: readonly CapabilityCallLedgerRecord[];
  readonly moreCalls: boolean;
  readonly usageRecords: readonly UsageRecord[];
  readonly moreUsage: boolean;
}

const LaunchUsageLatestInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    threadId: z.string().min(1),
    launchId: z.string().min(1),
  })
  .strict();

const McpSchemaEnvironmentSchema = z
  .object({
    snapshotId: z.string().min(1),
    scope: z
      .object({
        workspaceId: z.string().min(1),
        threadId: z.string().min(1),
        turnId: z.string().min(1),
        launchId: z.string().min(1),
        triggerActor: z.unknown(),
      })
      .strict(),
    agent: z.object({ agentId: z.string().min(1) }).strict(),
    supply: z
      .object({
        mcpServers: z.array(
          z
            .object({
              id: z.string().min(1),
              schemaPolicy: z.enum(['tracking', 'pinned']),
              pinnedSchemaSnapshotId: z.string().nullable(),
            })
            .strict()
        ),
      })
      .strict(),
  })
  .strict();

const McpSchemaRecordInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    serverId: z.string().min(1),
    schemaSnapshotId: z.string().min(1),
    serverVersion: z.string().nullable().optional(),
    source: z.literal('live'),
    capabilityCallId: z.string().min(1).optional(),
    tools: z.array(WorkerCapabilityMcpToolSchema),
    environmentPackage: McpSchemaEnvironmentSchema,
  })
  .strict();

const McpSchemaApproveInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    catalogEntryId: z.string().min(1),
    schemaSnapshotId: z.string().min(1),
    schemaDigest: z.string().regex(/^[a-f0-9]{64}$/),
    /** What was accepted when the person was asked. The decision is about exactly this change. */
    replacedDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  })
  .strict();

const McpSchemaImportInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    snapshots: z.array(
      z
        .object({
          capturedAt: z.string().min(1),
          catalogEntryId: z.string().min(1),
          contentDigest: z.string().min(1),
          schemaSnapshotId: z.string().min(1),
          serverVersion: z.string().nullable(),
          source: z.enum(['aep', 'live']),
          sourceRef: z.string().nullable(),
          toolsJson: z.string().optional(),
          tools: z.array(WorkerCapabilityMcpToolSchema),
          workspaceId: z.string().min(1),
        })
        .strict()
    ),
  })
  .strict();

const McpSchemaReadInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('retained'),
      workspaceId: z.string().min(1),
      catalogEntryId: z.string().min(1),
      schemaSnapshotId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('current'),
      workspaceId: z.string().min(1),
      catalogEntryId: z.string().min(1),
      pinnedSchemaSnapshotId: z.string().nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('admission'),
      workspaceId: z.string().min(1),
      catalogEntryId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('turn'),
      workspaceId: z.string().min(1),
      threadId: z.string().min(1),
      turnId: z.string().min(1),
      launchId: z.string().min(1),
      packageSnapshotId: z.string().min(1),
      catalogEntryId: z.string().min(1),
      schemaPolicy: z.enum(['tracking', 'pinned']),
      pinnedSchemaSnapshotId: z.string().nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('exportable'),
      workspaceId: z.string().min(1),
    })
    .strict(),
]);

const SubscriptionAuditCheckInputSchema = z
  .object({
    redeemRequestId: z.string().min(1),
    resetResourcePrefix: z.string().min(1),
    accountResource: z.string().min(1),
    weeklyWindowSuffix: z.string().min(1).optional(),
  })
  .strict();

const CallWriteCacheInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    callId: z.string().min(1),
    runtimeCacheLineageRef: z
      .string()
      .regex(/^rcl_[a-f0-9]{24}$/)
      .nullable(),
    summary: z.string().min(1),
  })
  .strict();

const WorkerRawOutputPositionSchema = z
  .object({
    attemptId: z.string().min(1).max(4096),
    partId: z.number().int().nonnegative().safe(),
    field: z.enum(['text', 'tool-arguments', 'reasoning']),
    fromBytePosition: z.number().int().nonnegative().safe(),
    bytePosition: z.number().int().nonnegative().safe(),
  })
  .strict();

const WorkerRawOutputMutateInputSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('initialize'),
      workspaceId: z.string().min(1),
      threadId: z.string().min(1),
      turnId: z.string().min(1),
      callId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('observe'),
      workspaceId: z.string().min(1),
      threadId: z.string().min(1),
      turnId: z.string().min(1),
      callId: z.string().min(1),
      positions: z.array(WorkerRawOutputPositionSchema),
    })
    .strict(),
  z
    .object({
      action: z.literal('invalidate'),
      workspaceId: z.string().min(1),
      threadId: z.string().min(1),
      turnId: z.string().min(1),
      callId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('settle'),
      workspaceId: z.string().min(1),
      threadId: z.string().min(1),
      turnId: z.string().min(1),
      callId: z.string().min(1),
      complete: z.boolean(),
    })
    .strict(),
]);

const WorkerRawOutputReadInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('summary'),
      workspaceId: z.string().min(1),
      threadId: z.string().min(1),
      turnId: z.string().min(1),
      requireAvailable: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('admission-check'),
      workspaceId: z.string().min(1),
      threadId: z.string().min(1),
      turnId: z.string().min(1),
      excludeCallId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('final-status'),
      workspaceId: z.string().min(1),
      threadId: z.string().min(1),
      turnId: z.string().min(1),
      completion: z.boolean(),
    })
    .strict(),
]);

const TurnReasoningEffortReadInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    threadId: z.string().min(1),
    turnId: z.string().min(1),
  })
  .strict();

function refuse(
  code: ApprovedStorageRefusalCode,
  check: string,
  stage: 'validate' | 'authorize' | 'execute' = 'execute',
  cause?: unknown
): never {
  throw new StorageOperationRefusalError(
    code,
    { owner: 'Gateway', check, stage },
    cause === undefined ? undefined : { cause }
  );
}

function scopeDbKey(input: {
  readonly scope: 'core' | 'workspace';
  readonly workspaceId?: string | undefined;
}): string {
  if (input.scope === 'workspace') {
    if (!input.workspaceId) refuse('invalid_request', 'workspace-id', 'validate');
    return `workspace:${input.workspaceId}`;
  }
  return 'core';
}

function assertScopeMatch(
  ctx: StorageReadContext | StorageWriteContext,
  input: { readonly scope: 'core' | 'workspace' }
): void {
  if (ctx.scope !== input.scope) {
    refuse('invalid_request', 'scope-mismatch', 'validate');
  }
}

/** Produces a stable deduplicated sorted source id list. */
export function normalizeSourceIds(sourceIds: readonly string[] | null | undefined): string[] {
  return [...new Set(sourceIds ?? [])].filter((sourceId) => sourceId.length > 0).sort();
}

/** Parses stored source ids JSON. */
export function parseSourceIdsJson(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? normalizeSourceIds(
          parsed.filter((sourceId): sourceId is string => typeof sourceId === 'string')
        )
      : [];
  } catch {
    return [];
  }
}

/** Serializes source ids for SQLite storage. */
export function sourceIdsJson(sourceIds: readonly string[] | null | undefined): string {
  return JSON.stringify(normalizeSourceIds(sourceIds));
}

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

/** Fails closed when a ledger value contains raw sensitive field names. */
export function assertNoUnsafeLedgerValue(value: unknown): void {
  const unsafeKey = findUnsafeLedgerKey(value);
  if (unsafeKey) {
    throw new Error('Capability usage ledger values must be redacted before recording.');
  }
}

function findUnsafeLedgerKey(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  for (const [key, nested] of Object.entries(value)) {
    if (/(prompt|argument|result|secret|token|credential|password|cache[_-]?key)/i.test(key)) {
      return key;
    }
    const nestedKey = findUnsafeLedgerKey(nested);
    if (nestedKey) return nestedKey;
  }
  return null;
}

/** Requires existing Workspace LLM/MCP attribution before admission writes or dispatches. */
export function assertWorkspaceCapabilityActor(input: {
  readonly scope?: 'core' | 'workspace' | undefined;
  readonly workspaceDb?: { readonly scope: string } | undefined;
  readonly family: string;
  readonly authorityActor?: ActorRef | null | undefined;
}): void {
  const scope = input.scope ?? input.workspaceDb?.scope;
  if (scope === 'workspace' && (input.family === 'llm' || input.family === 'mcp')) {
    if (input.authorityActor == null) {
      throw new TypeError('Workspace LLM/MCP admission requires an authority actor.');
    }
  }
}

function isBoundAdministrationCallRow(
  row: Pick<CapabilityCallRow, 'step_ordinal' | 'invocation_input_hash'>
): boolean {
  return row.step_ordinal != null || row.invocation_input_hash != null;
}

function isBoundAdministrationToolTarget(target: {
  readonly capabilityId: string;
  readonly operation: string;
}): boolean {
  return (
    target.capabilityId === ADMINISTRATION_POLICY_PROPOSE_TOOL ||
    target.operation === ADMINISTRATION_POLICY_PROPOSE_TOOL
  );
}

function isUncertainBoundStatus(status: AdministrationToolCallStatus): boolean {
  return status === 'unknown' || status === 'interrupted' || status === 'timed-out';
}

function assertValidBoundRowColumns(call: CapabilityCallRow, server: boolean): void {
  if (!isBoundAdministrationCallRow(call)) return;
  if (server) {
    throw new Error('Bound Administration capability call cannot belong to Server scope.');
  }
  if (
    call.schema_version !== 1 ||
    call.family !== ADMINISTRATION_POLICY_PROPOSE_FAMILY ||
    call.capability_id !== ADMINISTRATION_POLICY_PROPOSE_TOOL ||
    call.operation !== ADMINISTRATION_POLICY_PROPOSE_TOOL ||
    typeof call.step_ordinal !== 'number' ||
    !Number.isSafeInteger(call.step_ordinal) ||
    call.step_ordinal < 1 ||
    typeof call.invocation_input_hash !== 'string' ||
    !INVOCATION_INPUT_HASH_REGEX.test(call.invocation_input_hash) ||
    !call.thread_id ||
    !call.turn_id ||
    !call.item_id ||
    !call.request_id
  ) {
    throw new Error('Bound Administration capability call record is damaged.');
  }
}

/** Reads one capability call row by id inside an open storage transaction (P48). */
export function findCapabilityCallByIdInTx(
  tx: StorageReadTx,
  callId: string
): CapabilityCallRow | undefined {
  const row = tx.get<CapabilityCallRow>('SELECT * FROM capability_calls WHERE call_id = ?', callId);
  if (row) readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
  return row;
}

/** Reads paired attribution captured before effect contact. */
export function readCapabilityAdmissionAttributionInTx(
  tx: StorageReadTx,
  callId: string
): Pick<AuditEvent, 'actor' | 'delegatedBy' | 'authentication' | 'requestId'> {
  const row = tx.get(
    "SELECT * FROM audit_events WHERE capability_call_id = ? AND action = 'capability.admit' ORDER BY created_at, audit_event_id LIMIT 1",
    callId
  );
  const event = row ? readAuditEventRowV1(row) : undefined;
  return {
    requestId: event?.requestId ?? null,
    actor: event?.actor ?? null,
    ...(event?.delegatedBy ? { delegatedBy: event.delegatedBy } : {}),
    ...(event?.authentication ? { authentication: event.authentication } : {}),
  };
}

/**
 * Reads the exact admission proof branch for one capability call (`readAdmission`, S3 §§4.4, 5.1).
 *
 * Distinguishes direct baseline snapshot proof (`policy_snapshot_id` / `openkit.admission/proof`)
 * from a linked governed decision (`admission_decision_id` / `capability.admit.permission_decision_id`),
 * reports missing links as missing without inventing a decision, and never depends on OTel telemetry.
 */
export function readCapabilityAdmissionProofInTx(
  tx: StorageReadTx,
  callId: string
): CapabilityAdmissionProofRead {
  const call = findCapabilityCallByIdInTx(tx, callId);
  if (!call) {
    return { kind: 'missing', callId, reason: 'call-not-found' };
  }
  const auditRow = tx.get(
    "SELECT * FROM audit_events WHERE capability_call_id = ? AND action = 'capability.admit' ORDER BY created_at, audit_event_id LIMIT 1",
    callId
  );
  const admitEvent = auditRow ? readAuditEventRowV1(auditRow) : undefined;
  let extensionProof: z.infer<typeof AdmissionProofExtensionSchema> | undefined;
  if (call.extensions_json) {
    try {
      const parsed = CanonicalCapabilityCallExtensionsSchema.safeParse(
        JSON.parse(call.extensions_json)
      );
      if (parsed.success) {
        extensionProof = parsed.data[ADMISSION_PROOF_EXTENSION_KEY];
      }
    } catch {
      // Malformed extensions are caught by row validation; never invent a proof here.
    }
  }
  const colSnapshotId = call.policy_snapshot_id ?? null;
  if (
    colSnapshotId !== null &&
    extensionProof !== undefined &&
    colSnapshotId !== extensionProof.policySnapshotId
  ) {
    return { kind: 'missing', callId, reason: 'conflicting-proof' };
  }
  const policySnapshotId = colSnapshotId ?? extensionProof?.policySnapshotId ?? null;
  const admissionDecisionId =
    call.admission_decision_id ?? admitEvent?.permissionDecisionId ?? null;

  if (policySnapshotId !== null && admissionDecisionId !== null) {
    return { kind: 'missing', callId, reason: 'conflicting-proof' };
  }
  const callMeta = {
    callId,
    family: call.family as CapabilityCallFamily,
    operation: call.operation,
    capabilityId: call.capability_id,
    providerRef: call.provider_ref,
    serviceRef: call.service_ref,
    status: call.status,
  };
  if (policySnapshotId !== null) {
    if (!admitEvent || !admitEvent.actor) {
      return { kind: 'missing', callId, reason: 'missing-admit-audit' };
    }
    return {
      kind: 'baseline',
      ...callMeta,
      policySnapshotId,
      enforcementPoint: extensionProof?.enforcementPoint ?? null,
      auditEventId: admitEvent.id,
      actor: admitEvent.actor,
      ...(admitEvent.delegatedBy ? { delegatedBy: admitEvent.delegatedBy } : {}),
      requestId: admitEvent.requestId ?? call.request_id ?? null,
      occurredAt: admitEvent.occurredAt,
    };
  }
  if (admissionDecisionId !== null) {
    const decisionRow = tx.get<{ readonly result: string }>(
      'SELECT result FROM permission_decisions WHERE decision_id = ?',
      admissionDecisionId
    );
    return {
      kind: 'decision',
      ...callMeta,
      admissionDecisionId,
      decisionPresent: decisionRow !== undefined,
      decisionResult: decisionRow?.result ?? null,
      auditEventId: admitEvent?.id ?? null,
      actor: admitEvent?.actor ?? null,
      ...(admitEvent?.delegatedBy ? { delegatedBy: admitEvent.delegatedBy } : {}),
      requestId: admitEvent?.requestId ?? call.request_id ?? null,
      occurredAt: admitEvent?.occurredAt ?? call.started_at ?? null,
    };
  }
  return { kind: 'missing', callId, reason: 'no-proof' };
}

interface CallRouteEntryRow {
  readonly call_id: string;
  readonly ordinal: number;
  readonly kind: 'attempt' | 'unavailable';
  readonly route_member_id: string;
  readonly outcome: string | null;
  readonly source_ref: string | null;
}

function readValidatedCallRouteEntriesInTx(
  tx: StorageReadTx
): Map<string, readonly CallRouteEntryRow[]> {
  const byCall = new Map<string, CallRouteEntryRow[]>();
  for (const raw of tx.all<Record<string, unknown>>(
    `SELECT call_id, ordinal, kind, route_member_id, outcome, source_ref
     FROM call_route_entries
     ORDER BY call_id ASC, ordinal ASC`
  )) {
    if (
      typeof raw.call_id !== 'string' ||
      raw.call_id.length === 0 ||
      typeof raw.ordinal !== 'number' ||
      !Number.isSafeInteger(raw.ordinal) ||
      raw.ordinal < 0 ||
      (raw.kind !== 'attempt' && raw.kind !== 'unavailable') ||
      typeof raw.route_member_id !== 'string' ||
      raw.route_member_id.length === 0 ||
      (raw.outcome !== null && typeof raw.outcome !== 'string') ||
      (raw.source_ref !== null && typeof raw.source_ref !== 'string')
    ) {
      throw new Error('Invalid call_route_entries row.');
    }
    const row: CallRouteEntryRow = {
      call_id: raw.call_id,
      ordinal: raw.ordinal,
      kind: raw.kind,
      route_member_id: raw.route_member_id,
      outcome: raw.outcome,
      source_ref: raw.source_ref,
    };
    const entries = byCall.get(row.call_id) ?? [];
    if (row.ordinal !== entries.length) {
      throw new Error(`Non-contiguous call_route_entries ordinal for ${row.call_id}.`);
    }
    entries.push(row);
    byCall.set(row.call_id, entries);
  }
  return byCall;
}

/**
 * Carries forward surviving and uncertain capability calls (including external Action calls,
 * exact inputs/targets, and replay receipts), their ordered `call_route_entries`, and their usage
 * from the replaced owner database into the staged restore copy so restoring a pre-effect backup
 * can never erase a delivered or uncertain effect or its route lineage (S3 §4.5, Verdict R1 finding 1).
 *
 * Lives in `gateway-storage.ts` as the single writer of `capability_calls`, `call_route_entries`,
 * and `usage_records`.
 */
export function restoreGatewayHistoryInTx(
  copyTx: StorageWriteTx,
  replacedTx: StorageReadTx,
  options?: { readonly server?: boolean | undefined }
): void {
  const server = options?.server ?? false;
  const copyCalls = new Map<string, CapabilityCallRow>();
  for (const row of copyTx.all<CapabilityCallRow>('SELECT * FROM capability_calls')) {
    copyCalls.set(row.call_id, row);
  }

  for (const row of replacedTx.all<CapabilityCallRow>('SELECT * FROM capability_calls')) {
    capabilityCallFromRow(row, server);
    const existing = copyCalls.get(row.call_id);
    if (existing) {
      if (
        existing.family !== row.family ||
        existing.operation !== row.operation ||
        existing.capability_id !== row.capability_id ||
        ((isBoundAdministrationCallRow(existing) || isBoundAdministrationCallRow(row)) &&
          (existing.step_ordinal !== row.step_ordinal ||
            existing.invocation_input_hash !== row.invocation_input_hash ||
            existing.thread_id !== row.thread_id ||
            existing.turn_id !== row.turn_id ||
            existing.item_id !== row.item_id ||
            existing.request_id !== row.request_id))
      ) {
        throw new Error(`Restored capability call ${row.call_id} contradicts replaced history.`);
      }
      if (existing.status !== row.status || existing.extensions_json !== row.extensions_json) {
        copyTx.run(
          `UPDATE capability_calls
           SET status = ?, error_code = ?, completed_at = ?, extensions_json = ?
           WHERE call_id = ?`,
          row.status,
          row.error_code,
          row.completed_at,
          row.extensions_json,
          row.call_id
        );
      }
      continue;
    }

    const columns = Object.keys(row);
    const placeholders = columns.map(() => '?').join(', ');
    copyTx.run(
      `INSERT INTO capability_calls (${columns.join(', ')}) VALUES (${placeholders})`,
      ...columns.map((col) => (row as unknown as Record<string, unknown>)[col])
    );
  }

  const copyHasRoutes = hasCallRouteEntriesTableInTx(copyTx);
  const replacedHasRoutes = hasCallRouteEntriesTableInTx(replacedTx);
  if (!copyHasRoutes && replacedHasRoutes) {
    const anyReplacedRoute = replacedTx.get('SELECT 1 FROM call_route_entries LIMIT 1');
    if (anyReplacedRoute) {
      throw new Error(
        'Restored database is missing call_route_entries required by replaced history.'
      );
    }
  } else if (copyHasRoutes) {
    const copyRoutes = readValidatedCallRouteEntriesInTx(copyTx);
    if (replacedHasRoutes) {
      const replacedRoutes = readValidatedCallRouteEntriesInTx(replacedTx);
      for (const [callId, copyEntries] of copyRoutes) {
        const replacedEntries = replacedRoutes.get(callId);
        if (!replacedEntries || replacedEntries.length < copyEntries.length) {
          throw new Error(
            `Restored call_route_entries for ${callId} contradicts replaced history.`
          );
        }
        const existingCall = copyCalls.get(callId);
        for (let i = 0; i < copyEntries.length; i += 1) {
          const c = copyEntries[i]!;
          const r = replacedEntries[i]!;
          if (
            c.ordinal !== r.ordinal ||
            c.kind !== r.kind ||
            c.route_member_id !== r.route_member_id ||
            c.source_ref !== r.source_ref
          ) {
            throw new Error(
              `Restored call_route_entries for ${callId} contradicts replaced history.`
            );
          }
          if (c.outcome !== r.outcome) {
            if (existingCall?.status !== 'running') {
              throw new Error(
                `Restored call_route_entries for ${callId} contradicts replaced history.`
              );
            }
            copyTx.run(
              'UPDATE call_route_entries SET outcome = ? WHERE call_id = ? AND ordinal = ?',
              r.outcome,
              callId,
              r.ordinal
            );
          }
        }
      }
      for (const [callId, replacedEntries] of replacedRoutes) {
        const prefixLen = copyRoutes.get(callId)?.length ?? 0;
        for (let i = prefixLen; i < replacedEntries.length; i += 1) {
          const entry = replacedEntries[i]!;
          copyTx.run(
            `INSERT INTO call_route_entries (
               call_id, ordinal, kind, route_member_id, outcome, source_ref
             ) VALUES (?, ?, ?, ?, ?, ?)`,
            entry.call_id,
            entry.ordinal,
            entry.kind,
            entry.route_member_id,
            entry.outcome,
            entry.source_ref
          );
        }
      }
    }
  }

  const existingUsageIds = new Set(
    copyTx.all<{ readonly id: string }>('SELECT usage_id AS id FROM usage_records').map((r) => r.id)
  );
  for (const row of replacedTx.all<Record<string, unknown>>('SELECT * FROM usage_records')) {
    usageRecordFromRow(row, server);
    const id = String(row.usage_id);
    if (existingUsageIds.has(id)) continue;
    const columns = Object.keys(row);
    const placeholders = columns.map(() => '?').join(', ');
    copyTx.run(
      `INSERT INTO usage_records (${columns.join(', ')}) VALUES (${placeholders})`,
      ...columns.map((col) => row[col])
    );
  }
}

/** A descriptive observation is not part of replay proof. Unverified roots cannot attest its origin. */
export function storedActionReceipt(row: CapabilityCallRow) {
  const extensions = CanonicalCapabilityCallExtensionsSchema.parse(
    JSON.parse(row.extensions_json ?? '{}')
  );
  const raw = extensions[ACTION_RECEIPT_EXTENSION_KEY];
  const receipt = validateActionReceiptExtension(raw, 'read');
  return { receipt, unverifiedObservation: Object.hasOwn(raw as object, 'destinationObservation') };
}

/** Removes any external MCP Action write result from an extensions object without failing on a damaged receipt. */
export function stripActionReceiptResultFromExtensions(
  extensions: z.infer<typeof CanonicalCapabilityCallExtensionsSchema> | undefined
): z.infer<typeof CanonicalCapabilityCallExtensionsSchema> | undefined {
  if (!extensions || !Object.hasOwn(extensions, ACTION_RECEIPT_EXTENSION_KEY)) return extensions;
  const receipt = extensions[ACTION_RECEIPT_EXTENSION_KEY];
  if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) {
    const { [ACTION_RECEIPT_EXTENSION_KEY]: _damaged, ...withoutDamagedReceipt } = extensions;
    return withoutDamagedReceipt;
  }
  const record = receipt as Record<string, unknown>;
  if (!Object.hasOwn(record, 'result') && !Object.hasOwn(record, 'destinationObservation'))
    return extensions;
  const { result: _omitted, destinationObservation: _unverified, ...sanitizedReceipt } = record;
  return { ...extensions, [ACTION_RECEIPT_EXTENSION_KEY]: sanitizedReceipt };
}

/** Removes any external MCP Action write result from a raw `capability_calls` row for Workspace export. */
export function stripActionReceiptResultFromRow<
  TRow extends { readonly extensions_json: string | null },
>(row: TRow): TRow {
  if (row.extensions_json === null) return row;
  const parsed = CanonicalCapabilityCallExtensionsSchema.parse(JSON.parse(row.extensions_json));
  const sanitized = stripActionReceiptResultFromExtensions(parsed);
  if (sanitized === parsed) return row;
  return { ...row, extensions_json: JSON.stringify(sanitized) };
}

/** Converts one stored capability call row into an exportable record (omitting external Action receipt results). */
export function capabilityCallFromRow(row: unknown, server = false): CapabilityCallLedgerRecord {
  const call = row as CapabilityCallRow;
  if (server && call.workspace_id !== null) {
    throw new Error('Server capability call database owner mismatch.');
  }
  readRetainedV1({ schemaVersion: call.schema_version }, () => undefined);
  assertValidBoundRowColumns(call, server);
  const extensions =
    call.extensions_json === null
      ? undefined
      : stripActionReceiptResultFromExtensions(
          CanonicalCapabilityCallExtensionsSchema.parse(JSON.parse(call.extensions_json))
        );
  const publicExtensions =
    extensions === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(extensions).filter(([key]) =>
            Object.hasOwn(CapabilityCallExtensionsSchema.shape, key)
          )
        );
  const protocolCall = CapabilityCallSchema.parse({
    id: call.call_id,
    owner: server ? { kind: 'server' } : { kind: 'workspace', workspaceId: call.workspace_id },
    threadId: call.thread_id,
    turnId: call.turn_id,
    itemId: call.item_id,
    agentId: call.agent_id,
    launchId: call.launch_id,
    packageSnapshotId: call.package_snapshot_id,
    schemaSnapshotId: call.schema_snapshot_id,
    runtimeOriginRef: call.runtime_origin_ref,
    runtimeCacheLineageRef: call.runtime_cache_lineage_ref,
    requestId: call.request_id,
    sourceIds: parseSourceIdsJson(call.source_ids_json),
    capabilityId: call.capability_id,
    status: call.status,
    summary: call.summary,
    errorCode: call.error_code,
    startedAt: call.started_at,
    completedAt: call.completed_at,
    ...(call.system_prompt_digest === null
      ? {}
      : { systemPromptDigest: call.system_prompt_digest }),
    ...(publicExtensions && Object.keys(publicExtensions).length > 0
      ? { extensions: publicExtensions }
      : {}),
  });

  return {
    ...protocolCall,
    ...(extensions === undefined ? {} : { extensions }),
    family: call.family as CapabilityCallFamily,
    operation: call.operation,
    providerRef: call.provider_ref,
    serviceRef: call.service_ref,
    redactionClass: call.redaction_class,
  };
}

/** Converts one stored usage row into a protocol usage record. */
export function usageRecordFromRow(row: unknown): UsageRecord;
export function usageRecordFromRow(row: unknown, server: boolean): UsageRecord | ServerUsageRecord;
export function usageRecordFromRow(row: unknown, server = false): UsageRecord | ServerUsageRecord {
  const usage = row as Record<string, unknown>;
  readRetainedV1({ schemaVersion: usage.schema_version }, () => undefined);
  return (server ? ServerUsageRecordSchema : UsageRecordSchema).parse({
    id: usage.usage_id,
    ...(server ? { owner: { kind: 'server' } } : { workspaceId: usage.workspace_id }),
    threadId: usage.thread_id,
    turnId: usage.turn_id,
    itemId: usage.item_id,
    capabilityCallId: usage.capability_call_id,
    requestId: usage.request_id,
    agentId: usage.agent_id,
    launchId: usage.launch_id,
    responsibleUserId: usage.responsible_user_id,
    sourceIds: parseSourceIdsJson(String(usage.source_ids_json ?? '[]')),
    category: usage.category,
    unit: usage.unit,
    quantity: usage.quantity,
    modelId: usage.model_id,
    providerModel: usage.provider_model ?? null,
    providerRef: usage.provider_ref,
    source: usage.source,
    recordedAt: usage.recorded_at,
  });
}

function capabilityAuditSeverity(
  status: z.infer<typeof TerminalStatusSchema>
): 'info' | 'warning' | 'error' {
  if (status === 'succeeded') return 'info';
  return status === 'failed' || status === 'timed-out' ? 'error' : 'warning';
}

export function capabilityAuditOutcome(
  status: z.infer<typeof TerminalStatusSchema>
): 'succeeded' | 'denied' | 'unknown' | 'failed' | 'cancelled' {
  if (status === 'succeeded' || status === 'denied' || status === 'unknown') return status;
  if (status === 'failed' || status === 'timed-out') return 'failed';
  return 'cancelled';
}

function capabilityAuditSummary(
  status: z.infer<typeof TerminalStatusSchema>,
  call: CapabilityCallRow,
  errorCode: string | null,
  diagnostics: {
    readonly upstreamHttpStatus?: number | undefined;
    readonly refusedResultBytes?: number | undefined;
  }
): string {
  if (status === 'succeeded') {
    return `Capability call succeeded: ${call.summary ?? call.capability_id}`;
  }
  return (
    `Capability call ${status}: ${errorCode ?? call.capability_id}` +
    (diagnostics.upstreamHttpStatus === undefined
      ? ''
      : ` Upstream HTTP status: ${diagnostics.upstreamHttpStatus}.`) +
    (diagnostics.refusedResultBytes === undefined
      ? ''
      : ` Refused result size: ${diagnostics.refusedResultBytes} bytes.`)
  );
}

/**
 * Whether only a link that a Tool call gets after its start tells this stored call from a repeat of its
 * start: the link to a Pending Request, or to the Item that shows how the call ended. Any other
 * difference is a conflict.
 */
function isLinkedAfterStart(
  tx: StorageReadTx,
  stored: CapabilityCallRow,
  context: GatewayCallContext | ServerGatewayCallContext
): boolean {
  return (
    'workspaceId' in context &&
    context.family === 'mcp' &&
    context.requestId == null &&
    context.itemId == null &&
    (stored.item_id === serverCallItemId(stored.call_id) ||
      tx.get(
        'SELECT 1 AS held FROM pending_requests WHERE thread_id = ? AND request_item_id = ?',
        stored.thread_id,
        stored.item_id
      ) !== undefined)
  );
}

/** Starts one durable capability call inside a storage write transaction. */
export function startCapabilityCallInTx(
  tx: StorageWriteTx,
  scope: 'core' | 'workspace',
  workspaceId: string | null,
  input: {
    readonly callId?: string | undefined;
    readonly context: GatewayCallContext | ServerGatewayCallContext;
    /** The decision that let this call run or refused it. It is stored with the call or not at all. */
    readonly decision?: PreparedControlPermissionDecision | undefined;
    /** S3 §4.4 XOR admission proof: direct baseline snapshot OR governed decision ID, never both. */
    readonly admissionProof?: CapabilityCallAdmissionProof | undefined;
    /** When true, refuse starting the call unless a complete baseline or decision proof is supplied. */
    readonly requireAdmissionProof?: boolean | undefined;
    readonly auditLineage?: CapabilityAuditLineage | undefined;
    readonly systemPromptDigest?: string | undefined;
    readonly initializeRaw?: boolean | undefined;
    readonly actionReceipt?: ActionReceiptExtension | undefined;
    readonly actionApprovalId?: string | undefined;
    readonly actionSummary?: string | undefined;
    readonly now?: string | undefined;
  }
): StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext> {
  const { context } = input;
  // Bound Administration Tool calls cannot be created or reused through generic start.
  if (isBoundAdministrationToolTarget(context)) {
    refuse('invalid_request', 'bound-call-requires-governed-admission', 'validate');
  }
  if (input.callId) {
    const existingById = findCapabilityCallByIdInTx(tx, input.callId);
    if (existingById && isBoundAdministrationCallRow(existingById)) {
      refuse('capability_call_conflict', 'bound-call-generic-start-forbidden');
    }
  }
  const incomingActor =
    context.authorityActor == null ? null : ActorRefSchema.parse(context.authorityActor);
  assertWorkspaceCapabilityActor({
    scope,
    family: context.family,
    authorityActor: incomingActor,
  });

  // S3 §4.4: enforce strict XOR between direct baseline `policy_snapshot_id` and linked
  // governed `admission_decision_id`, and refuse missing required actor/proof before dispatch.
  if (input.requireAdmissionProof && !input.admissionProof && !input.decision) {
    refuse('invalid_request', 'admit-proof-required', 'validate');
  }
  let resolvedPolicySnapshotId: string | null = null;
  let resolvedAdmissionDecisionId: string | null = null;
  if (input.admissionProof) {
    if (!incomingActor) {
      refuse('invalid_request', 'admit-proof-missing-actor', 'validate');
    }
    if (input.admissionProof.kind === 'baseline') {
      if (input.decision) {
        refuse('invalid_request', 'admit-proof-conflicting-decision', 'validate');
      }
      if (!input.admissionProof.policySnapshotId || !input.admissionProof.enforcementPoint) {
        refuse('invalid_request', 'admit-proof-baseline-incomplete', 'validate');
      }
      resolvedPolicySnapshotId = input.admissionProof.policySnapshotId;
    } else {
      if (
        input.decision &&
        input.decision.decisionId !== input.admissionProof.admissionDecisionId
      ) {
        refuse('invalid_request', 'admit-proof-decision-mismatch', 'validate');
      }
      if (!input.admissionProof.admissionDecisionId) {
        refuse('invalid_request', 'admit-proof-decision-missing', 'validate');
      }
      if (
        !input.decision &&
        !tx.get(
          'SELECT 1 FROM permission_decisions WHERE decision_id = ?',
          input.admissionProof.admissionDecisionId
        )
      ) {
        refuse('invalid_request', 'admit-proof-decision-not-found', 'validate');
      }
      resolvedAdmissionDecisionId = input.admissionProof.admissionDecisionId;
    }
  } else if (input.decision) {
    resolvedAdmissionDecisionId = input.decision.decisionId;
  }
  if (resolvedPolicySnapshotId !== null && resolvedAdmissionDecisionId !== null) {
    refuse('invalid_request', 'admit-proof-xor-violation', 'validate');
  }
  const {
    authorityActor: _authorityActor,
    delegatedBy: _delegatedBy,
    authentication: _authentication,
    ...safeContext
  } = context;
  assertNoUnsafeLedgerValue(safeContext);

  if (scope === 'workspace') {
    if (!workspaceId || !('workspaceId' in context) || context.workspaceId !== workspaceId) {
      refuse('invalid_request', 'workspace-owner-mismatch', 'validate');
    }
  } else if (workspaceId !== null || 'workspaceId' in context) {
    refuse('invalid_request', 'server-owner-mismatch', 'validate');
  }

  const startedAt = input.now ?? new Date().toISOString();
  const callId = input.callId ?? allocateEntityId('cap');
  const decisionBudget =
    scope === 'workspace' &&
    context.family === 'llm' &&
    context.operation === 'decision' &&
    context.capabilityId === 'llm.decision';
  const dayStart = `${startedAt.slice(0, 10)}T00:00:00.000Z`;
  const dayEnd = new Date(Date.parse(dayStart) + 86_400_000).toISOString();

  const protocolCall = CapabilityCallSchema.parse({
    id: callId,
    ...(scope === 'workspace'
      ? { owner: { kind: 'workspace', workspaceId: workspaceId! } }
      : { owner: { kind: 'server' } }),
    threadId: context.threadId ?? null,
    turnId: context.turnId ?? null,
    itemId: context.itemId ?? null,
    agentId: context.agentId ?? null,
    launchId: context.launchId ?? null,
    packageSnapshotId: context.packageSnapshotId ?? null,
    schemaSnapshotId: context.schemaSnapshotId ?? null,
    runtimeOriginRef: context.runtimeOriginRef ?? null,
    runtimeCacheLineageRef: context.runtimeCacheLineageRef ?? null,
    requestId: context.requestId ?? null,
    sourceIds: normalizeSourceIds(context.sourceIds),
    capabilityId: context.capabilityId,
    status: 'running',
    summary: context.summary ?? null,
    errorCode: null,
    startedAt,
    completedAt: null,
    ...(input.systemPromptDigest
      ? { systemPromptDigest: SystemPromptDigestSchema.parse(input.systemPromptDigest) }
      : {}),
  });

  if (input.actionReceipt) {
    const { requestId } = protocolCall;
    if (
      !workspaceId ||
      !requestId ||
      context.operation !== 'action.call' ||
      context.family !== 'mcp'
    )
      refuse('invalid_request', 'external-write-key');
    const { gates, call } = externalWriteOwner(tx, workspaceId, requestId);
    if (gates.length > 1 || call?.status === 'unknown')
      refuse('recovery_required', 'uncertain-external-write');
    const gate = gates[0];
    if (!call && (gate || input.actionApprovalId)) {
      const appId = ACTION_APPROVAL_NAMESPACES[input.actionReceipt.targetKey.origin];
      if (
        !gate ||
        gate.request_id !== input.actionApprovalId ||
        gate.claim !== 'claimed' ||
        gate.resolution !== 'granted' ||
        gate.request_id !== actionApprovalIds({ workspaceId, requestId, appId }).approvalId
      )
        refuse('idempotency_key_conflict', 'external-write-gate');
    }
  }
  const initialExtensionsObj: Record<string, unknown> = {};
  if (input.actionReceipt !== undefined) {
    initialExtensionsObj[ACTION_RECEIPT_EXTENSION_KEY] = validateActionReceiptExtension(
      input.actionReceipt,
      'write'
    );
  }
  if (input.admissionProof?.kind === 'baseline') {
    initialExtensionsObj[ADMISSION_PROOF_EXTENSION_KEY] = AdmissionProofExtensionSchema.parse({
      policySnapshotId: input.admissionProof.policySnapshotId,
      enforcementPoint: input.admissionProof.enforcementPoint,
    });
  }
  const initialExtensionsJson =
    Object.keys(initialExtensionsObj).length === 0
      ? null
      : JSON.stringify(CanonicalCapabilityCallExtensionsSchema.parse(initialExtensionsObj));

  const hasProofColumns = hasCapabilityAdmissionProofColumnsInTx(tx);
  const insertion = hasProofColumns
    ? tx.run(
        `INSERT OR IGNORE INTO capability_calls (
           schema_version,
           call_id,
           workspace_id,
           thread_id,
           turn_id,
           item_id,
           agent_id,
           launch_id,
           request_id,
           source_ids_json,
           capability_id,
           family,
           operation,
           status,
           summary,
           provider_ref,
           service_ref,
           redaction_class,
           error_code,
           started_at,
           completed_at,
           package_snapshot_id,
           schema_snapshot_id,
           runtime_origin_ref,
           runtime_cache_lineage_ref,
           system_prompt_digest,
           policy_snapshot_id,
           admission_decision_id,
           extensions_json
         ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE CASE WHEN ? THEN (
           SELECT count(*) FROM capability_calls
           WHERE workspace_id = ? AND family = 'llm' AND operation = 'decision'
             AND capability_id = 'llm.decision' AND started_at >= ? AND started_at < ?
         ) < 2000 ELSE 1 END`,
        writeRetainedV1(protocolCall).schemaVersion,
        protocolCall.id,
        protocolCall.owner.kind === 'workspace' ? protocolCall.owner.workspaceId : null,
        protocolCall.threadId,
        protocolCall.turnId,
        protocolCall.itemId,
        protocolCall.agentId,
        protocolCall.launchId,
        protocolCall.requestId,
        sourceIdsJson(protocolCall.sourceIds),
        protocolCall.capabilityId,
        context.family,
        context.operation,
        protocolCall.status,
        protocolCall.summary,
        context.providerRef ?? null,
        context.serviceRef ?? null,
        context.redactionClass,
        protocolCall.errorCode,
        protocolCall.startedAt,
        protocolCall.completedAt,
        protocolCall.packageSnapshotId,
        protocolCall.schemaSnapshotId,
        protocolCall.runtimeOriginRef,
        protocolCall.runtimeCacheLineageRef,
        protocolCall.systemPromptDigest ?? null,
        resolvedPolicySnapshotId,
        resolvedAdmissionDecisionId,
        initialExtensionsJson,
        decisionBudget ? 1 : 0,
        protocolCall.owner.kind === 'workspace' ? protocolCall.owner.workspaceId : null,
        dayStart,
        dayEnd
      )
    : tx.run(
        `INSERT OR IGNORE INTO capability_calls (
           schema_version,
           call_id,
           workspace_id,
           thread_id,
           turn_id,
           item_id,
           agent_id,
           launch_id,
           request_id,
           source_ids_json,
           capability_id,
           family,
           operation,
           status,
           summary,
           provider_ref,
           service_ref,
           redaction_class,
           error_code,
           started_at,
           completed_at,
           package_snapshot_id,
           schema_snapshot_id,
           runtime_origin_ref,
           runtime_cache_lineage_ref,
           system_prompt_digest,
           extensions_json
         ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE CASE WHEN ? THEN (
           SELECT count(*) FROM capability_calls
           WHERE workspace_id = ? AND family = 'llm' AND operation = 'decision'
             AND capability_id = 'llm.decision' AND started_at >= ? AND started_at < ?
         ) < 2000 ELSE 1 END`,
        writeRetainedV1(protocolCall).schemaVersion,
        protocolCall.id,
        protocolCall.owner.kind === 'workspace' ? protocolCall.owner.workspaceId : null,
        protocolCall.threadId,
        protocolCall.turnId,
        protocolCall.itemId,
        protocolCall.agentId,
        protocolCall.launchId,
        protocolCall.requestId,
        sourceIdsJson(protocolCall.sourceIds),
        protocolCall.capabilityId,
        context.family,
        context.operation,
        protocolCall.status,
        protocolCall.summary,
        context.providerRef ?? null,
        context.serviceRef ?? null,
        context.redactionClass,
        protocolCall.errorCode,
        protocolCall.startedAt,
        protocolCall.completedAt,
        protocolCall.packageSnapshotId,
        protocolCall.schemaSnapshotId,
        protocolCall.runtimeOriginRef,
        protocolCall.runtimeCacheLineageRef,
        protocolCall.systemPromptDigest ?? null,
        initialExtensionsJson,
        decisionBudget ? 1 : 0,
        protocolCall.owner.kind === 'workspace' ? protocolCall.owner.workspaceId : null,
        dayStart,
        dayEnd
      );

  if (insertion.changes === 1 && incomingActor) {
    const auditEvent = prepareAuditEvent({
      action: 'capability.admit',
      actor: incomingActor,
      ...(context.delegatedBy ? { delegatedBy: context.delegatedBy } : {}),
      ...(context.authentication ? { authentication: context.authentication } : {}),
      agentId: protocolCall.agentId,
      launchId: protocolCall.launchId,
      capabilityCallId: protocolCall.id,
      ...(resolvedAdmissionDecisionId ? { permissionDecisionId: resolvedAdmissionDecisionId } : {}),
      category: 'capability',
      itemId: protocolCall.itemId,
      now: new Date(startedAt),
      occurredAt: new Date(startedAt),
      outcome: 'unknown',
      requestId:
        protocolCall.requestId ??
        (input.auditLineage ? RequestIdSchema.parse(input.auditLineage.commandRequestId) : null),
      resource: `capability:${protocolCall.capabilityId}`,
      summary: input.actionSummary ?? 'Capability call admitted; effect outcome is not yet known.',
      threadId: protocolCall.threadId,
      turnId: protocolCall.turnId,
      workspaceId: scope === 'workspace' ? workspaceId : null,
    });
    appendAuditEvent(tx, auditEvent);
  }
  if (insertion.changes === 1 && input.decision) {
    recordProductPermissionDecisionInTx(tx, {
      ownerScope: scope === 'workspace' ? 'workspace' : 'server',
      workspaceId,
      decision: input.decision,
    });
  }

  let stored: CapabilityCallRow | undefined;
  if (context.requestId) {
    const byReq = tx.get<CapabilityCallRow>(
      `SELECT * FROM capability_calls
       WHERE workspace_id IS ? AND request_id = ? AND family = ? AND operation = ?
       ORDER BY started_at LIMIT 1`,
      workspaceId,
      context.requestId,
      context.family,
      context.operation
    );
    if (byReq) {
      readRetainedV1({ schemaVersion: byReq.schema_version }, () => undefined);
      stored = byReq;
    }
  }
  if (!stored) {
    const byId = findCapabilityCallByIdInTx(tx, callId);
    if (
      byId &&
      byId.workspace_id === workspaceId &&
      (byId.request_id === (context.requestId ?? null) || isLinkedAfterStart(tx, byId, context)) &&
      byId.family === context.family &&
      byId.operation === context.operation
    ) {
      stored = byId;
    }
  }
  if (!stored) {
    if (decisionBudget) {
      refuse('security_review_budget_exhausted', 'decision-budget');
    }
    refuse('capability_call_not_found', 'call-not-stored');
  }
  if (isBoundAdministrationCallRow(stored)) {
    refuse('capability_call_conflict', 'bound-call-generic-start-forbidden');
  }

  if (
    stored.capability_id !== protocolCall.capabilityId ||
    stored.thread_id !== protocolCall.threadId ||
    stored.turn_id !== protocolCall.turnId ||
    (stored.item_id !== protocolCall.itemId && !isLinkedAfterStart(tx, stored, context)) ||
    stored.agent_id !== protocolCall.agentId ||
    stored.launch_id !== protocolCall.launchId ||
    stored.package_snapshot_id !== protocolCall.packageSnapshotId ||
    // The first or the repeated start can come before anything knows the definitions of the Tool.
    (stored.schema_snapshot_id !== protocolCall.schemaSnapshotId &&
      stored.schema_snapshot_id !== null &&
      protocolCall.schemaSnapshotId !== null) ||
    stored.runtime_origin_ref !== protocolCall.runtimeOriginRef ||
    stored.runtime_cache_lineage_ref !== protocolCall.runtimeCacheLineageRef ||
    sourceIdsJson(parseSourceIdsJson(stored.source_ids_json)) !==
      sourceIdsJson(protocolCall.sourceIds) ||
    stored.provider_ref !== (context.providerRef ?? null) ||
    stored.service_ref !== (context.serviceRef ?? null) ||
    stored.redaction_class !== context.redactionClass
  ) {
    refuse('capability_call_conflict', 'attribution-conflict');
  }

  const storedActor = readCapabilityAdmissionAttributionInTx(tx, stored.call_id).actor ?? null;
  if (!isDeepStrictEqual(storedActor, incomingActor)) {
    refuse('capability_call_conflict', 'actor-conflict');
  }

  const started: StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext> = {
    id: stored.call_id,
    inserted: insertion.changes === 1,
    context: {
      agentId: stored.agent_id,
      launchId: stored.launch_id,
      authorityActor: storedActor,
      capabilityId: stored.capability_id,
      family: stored.family as CapabilityCallFamily,
      itemId: stored.item_id,
      operation: stored.operation,
      packageSnapshotId: stored.package_snapshot_id,
      schemaSnapshotId: stored.schema_snapshot_id,
      providerRef: stored.provider_ref,
      redactionClass: stored.redaction_class,
      requestId: stored.request_id,
      runtimeCacheLineageRef: stored.runtime_cache_lineage_ref,
      runtimeOriginRef: stored.runtime_origin_ref,
      serviceRef: stored.service_ref,
      sourceIds: parseSourceIdsJson(stored.source_ids_json),
      summary: stored.summary,
      threadId: stored.thread_id,
      turnId: stored.turn_id,
      ...(scope === 'workspace'
        ? { workspaceId: workspaceId! }
        : { owner: { kind: 'server' as const } }),
    },
    ...(insertion.changes === 0 && stored.completed_at
      ? { ended: { status: stored.status, errorCode: stored.error_code } }
      : {}),
  };

  if (input.initializeRaw) {
    if (
      scope !== 'workspace' ||
      !workspaceId ||
      !started.inserted ||
      !started.context.threadId ||
      !started.context.turnId ||
      started.context.serviceRef !== 'worker-inference-gateway' ||
      started.context.family !== 'llm'
    ) {
      refuse('worker_raw_output_authority', 'raw-output-init');
    }
    initializeWorkerRawOutputInTx(tx, workspaceId, started.id);
  }

  return started;
}

function projectUsageRecord(
  subject: {
    readonly stored: CapabilityCallRow;
    readonly scope: 'core' | 'workspace';
    readonly admittedActor: ActorRef | null;
  },
  record: UsageMeasurementInput,
  recordedAt: string
): UsageRecord | ServerUsageRecord {
  assertNoUnsafeLedgerValue(record);
  const { stored, scope, admittedActor } = subject;
  const fields = {
    id: record.usageId ?? allocateEntityId('use'),
    responsibleUserId: admittedActor ? responsibleUserIdForActor(admittedActor) : null,
    threadId: stored.thread_id,
    turnId: stored.turn_id,
    itemId: stored.item_id,
    capabilityCallId: stored.call_id,
    requestId: stored.request_id,
    agentId: stored.agent_id,
    launchId: stored.launch_id,
    sourceIds: parseSourceIdsJson(stored.source_ids_json),
    category: record.category,
    unit: record.unit,
    quantity: record.quantity,
    modelId: record.modelId ?? null,
    providerModel: record.providerModel ?? null,
    providerRef: record.providerRef ?? stored.provider_ref ?? null,
    source: record.source ?? null,
    recordedAt,
  };
  return scope === 'core'
    ? ServerUsageRecordSchema.parse({ ...fields, owner: { kind: 'server' } })
    : UsageRecordSchema.parse({ ...fields, workspaceId: stored.workspace_id });
}

function findEquivalentUsageRecordInTx(
  tx: StorageReadTx,
  usage: UsageRecord | ServerUsageRecord
): string | undefined {
  const row = tx.get<{ usage_id: string; schema_version: number }>(
    `SELECT usage_id, schema_version FROM usage_records
     WHERE capability_call_id IS ?
       AND category = ?
       AND unit = ?
       AND quantity = ?
       AND model_id IS ?
       AND provider_model IS ?
       AND provider_ref IS ?
       AND source IS ?
       AND source_ids_json = ?
     LIMIT 1`,
    usage.capabilityCallId,
    usage.category,
    usage.unit,
    usage.quantity,
    usage.modelId,
    usage.providerModel ?? null,
    usage.providerRef,
    usage.source,
    sourceIdsJson(usage.sourceIds)
  );
  if (row) readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
  return row?.usage_id;
}

/** Records measured usage linked to one started capability call inside a write transaction. */
export function recordUsageInTx(
  tx: StorageWriteTx,
  scope: 'core' | 'workspace',
  workspaceId: string | null,
  input: {
    readonly call: StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>;
    readonly records: readonly UsageMeasurementInput[];
    readonly now?: string | undefined;
  }
): string[] {
  if (
    scope === 'workspace'
      ? !('workspaceId' in input.call.context) || input.call.context.workspaceId !== workspaceId
      : !('owner' in input.call.context) || input.call.context.owner.kind !== 'server'
  ) {
    refuse('invalid_request', 'usage-owner-mismatch', 'validate');
  }
  const stored = findCapabilityCallByIdInTx(tx, input.call.id);
  if (
    !stored ||
    (scope === 'workspace'
      ? !workspaceId || stored.workspace_id !== workspaceId
      : stored.workspace_id !== null)
  ) {
    refuse('capability_call_not_found', 'usage-call-missing');
  }
  const admittedActor = readCapabilityAdmissionAttributionInTx(tx, stored.call_id).actor ?? null;
  const recordedAt = input.now ?? new Date().toISOString();
  const ids: string[] = [];
  for (const record of input.records) {
    let usage: UsageRecord | ServerUsageRecord;
    try {
      usage = projectUsageRecord({ stored, scope, admittedActor }, record, recordedAt);
    } catch (cause) {
      refuse('usage_record_failed', 'usage-validate', 'validate', cause);
    }
    const equivalent = findEquivalentUsageRecordInTx(tx, usage);
    if (equivalent) {
      ids.push(equivalent);
      continue;
    }
    tx.run(
      `INSERT INTO usage_records (
         schema_version,
         usage_id,
         workspace_id,
         thread_id,
         turn_id,
         item_id,
         capability_call_id,
         request_id,
         agent_id,
         launch_id,
         responsible_user_id,
         source_ids_json,
         category,
         unit,
         quantity,
         model_id,
         provider_model,
         provider_ref,
         source,
         recorded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      writeRetainedV1(usage).schemaVersion,
      usage.id,
      usage.workspaceId ?? null,
      usage.threadId,
      usage.turnId,
      usage.itemId,
      usage.capabilityCallId,
      usage.requestId,
      usage.agentId,
      usage.launchId,
      usage.responsibleUserId,
      sourceIdsJson(usage.sourceIds),
      usage.category,
      usage.unit,
      usage.quantity,
      usage.modelId,
      usage.providerModel ?? null,
      usage.providerRef,
      usage.source,
      usage.recordedAt
    );
    ids.push(usage.id);
  }
  return ids;
}

function verifyBoundAdministrationCallRowInTx(
  tx: StorageReadTx,
  workspaceId: string,
  row: CapabilityCallRow
):
  | { readonly ok: true; readonly call: BoundAdministrationToolCall }
  | { readonly ok: false; readonly reason: BoundAdministrationToolCallDamageReason } {
  if (!isBoundAdministrationCallRow(row)) {
    return { ok: false, reason: 'legacy-unbound-collision' };
  }
  if (row.workspace_id !== workspaceId || row.schema_version !== 1) {
    return { ok: false, reason: 'damaged-call-record' };
  }
  if (
    typeof row.step_ordinal !== 'number' ||
    !Number.isSafeInteger(row.step_ordinal) ||
    row.step_ordinal < 1 ||
    typeof row.invocation_input_hash !== 'string' ||
    !INVOCATION_INPUT_HASH_REGEX.test(row.invocation_input_hash) ||
    row.family !== ADMINISTRATION_POLICY_PROPOSE_FAMILY ||
    row.capability_id !== ADMINISTRATION_POLICY_PROPOSE_TOOL ||
    row.operation !== ADMINISTRATION_POLICY_PROPOSE_TOOL ||
    !row.thread_id ||
    !row.turn_id ||
    !row.item_id ||
    !row.request_id ||
    !row.started_at ||
    row.item_id !== serverCallItemId(row.call_id) ||
    !RequestIdSchema.safeParse(row.request_id).success
  ) {
    return { ok: false, reason: 'damaged-call-record' };
  }
  const parsedStatus = CapabilityCallStatusSchema.safeParse(row.status);
  if (!parsedStatus.success || parsedStatus.data === 'queued') {
    return { ok: false, reason: 'damaged-call-record' };
  }
  const status: AdministrationToolCallStatus = parsedStatus.data;
  if (status === 'running' && (row.completed_at !== null || row.error_code !== null)) {
    return { ok: false, reason: 'damaged-call-record' };
  }
  if (status !== 'running' && row.completed_at === null) {
    return { ok: false, reason: 'damaged-call-record' };
  }
  if (status === 'succeeded' && row.error_code !== null) {
    return { ok: false, reason: 'damaged-call-record' };
  }
  try {
    capabilityCallFromRow(row, false);
  } catch {
    return { ok: false, reason: 'damaged-call-record' };
  }

  const expectedResource = `capability:${ADMINISTRATION_POLICY_PROPOSE_TOOL}`;
  const admitRows = tx.all(
    "SELECT * FROM audit_events WHERE capability_call_id = ? AND action = 'capability.admit' ORDER BY created_at, audit_event_id",
    row.call_id
  );
  if (admitRows.length === 0) {
    return { ok: false, reason: 'missing-admit-audit' };
  }
  if (admitRows.length > 1) {
    return { ok: false, reason: 'contradictory-admit-audit' };
  }
  let admitEvent: AuditEvent;
  try {
    admitEvent = readAuditEventRowV1(admitRows[0]);
  } catch {
    return { ok: false, reason: 'contradictory-admit-audit' };
  }
  if (
    !admitEvent.actor ||
    admitEvent.workspaceId !== workspaceId ||
    admitEvent.threadId !== row.thread_id ||
    admitEvent.turnId !== row.turn_id ||
    admitEvent.itemId !== row.item_id ||
    admitEvent.requestId !== row.request_id ||
    admitEvent.agentId !== row.agent_id ||
    admitEvent.resource !== expectedResource
  ) {
    return { ok: false, reason: 'contradictory-admit-audit' };
  }

  const finishRows = tx.all(
    "SELECT * FROM audit_events WHERE capability_call_id = ? AND action = 'capability.finish' ORDER BY created_at, audit_event_id",
    row.call_id
  );
  let finishEvent: AuditEvent | null = null;
  if (status === 'running') {
    if (finishRows.length !== 0) {
      return { ok: false, reason: 'contradictory-finish-audit' };
    }
  } else {
    if (finishRows.length === 0) {
      return { ok: false, reason: 'missing-finish-audit' };
    }
    if (finishRows.length > 1) {
      return { ok: false, reason: 'contradictory-finish-audit' };
    }
    try {
      finishEvent = readAuditEventRowV1(finishRows[0]);
    } catch {
      return { ok: false, reason: 'contradictory-finish-audit' };
    }
    if (
      finishEvent.workspaceId !== workspaceId ||
      finishEvent.threadId !== row.thread_id ||
      finishEvent.turnId !== row.turn_id ||
      finishEvent.itemId !== row.item_id ||
      finishEvent.requestId !== row.request_id ||
      finishEvent.agentId !== row.agent_id ||
      finishEvent.resource !== expectedResource ||
      finishEvent.outcome !== capabilityAuditOutcome(status) ||
      !isDeepStrictEqual(finishEvent.actor, admitEvent.actor)
    ) {
      return { ok: false, reason: 'contradictory-finish-audit' };
    }
  }

  return {
    ok: true,
    call: {
      callId: row.call_id,
      workspaceId,
      threadId: row.thread_id,
      turnId: row.turn_id,
      itemId: row.item_id,
      requestId: row.request_id,
      stepOrdinal: row.step_ordinal,
      invocationInputHash: row.invocation_input_hash,
      family: ADMINISTRATION_POLICY_PROPOSE_FAMILY,
      capabilityId: ADMINISTRATION_POLICY_PROPOSE_TOOL,
      operation: ADMINISTRATION_POLICY_PROPOSE_TOOL,
      status,
      errorCode: row.error_code,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      agentId: row.agent_id,
      summary: row.summary,
      redactionClass: row.redaction_class,
      admitAuditEventId: admitEvent.id,
      authorityActor: admitEvent.actor,
      ...(admitEvent.delegatedBy ? { delegatedBy: admitEvent.delegatedBy } : {}),
      ...(admitEvent.authentication ? { authentication: admitEvent.authentication } : {}),
      finishAuditEventId: finishEvent?.id ?? null,
      finishAuditOutcome: finishEvent?.outcome ?? null,
    },
  };
}

/**
 * Classifies an existing bound Administration Tool call for recovery or duplicate inspection
 * inside a Workspace read/write transaction. Recovery-required states (uncertain, running,
 * legacy collisions, multiple rows, or damaged evidence) take precedence over mismatch.
 * Never authorizes dispatch.
 */
export function inspectBoundAdministrationToolCallInTx(
  tx: StorageReadTx,
  query: InspectBoundAdministrationToolCallQuery
): BoundAdministrationToolCallInspection {
  if (
    !query.workspaceId ||
    !query.turnId ||
    typeof query.stepOrdinal !== 'number' ||
    !Number.isSafeInteger(query.stepOrdinal) ||
    query.stepOrdinal < 1 ||
    !RequestIdSchema.safeParse(query.requestId).success ||
    (query.invocationInputHash !== undefined &&
      !INVOCATION_INPUT_HASH_REGEX.test(query.invocationInputHash))
  ) {
    refuse('invalid_request', 'bound-inspect-query', 'validate');
  }

  const matchedById = new Map<string, CapabilityCallRow>();
  const addRows = (rows: readonly CapabilityCallRow[]) => {
    for (const row of rows) {
      readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
      matchedById.set(row.call_id, row);
    }
  };
  addRows(
    tx.all<CapabilityCallRow>(
      `SELECT * FROM capability_calls
       WHERE workspace_id = ? AND turn_id = ? AND step_ordinal = ?`,
      query.workspaceId,
      query.turnId,
      query.stepOrdinal
    )
  );
  addRows(
    tx.all<CapabilityCallRow>(
      `SELECT * FROM capability_calls
       WHERE workspace_id = ? AND request_id = ?
         AND (capability_id = ? OR operation = ?)`,
      query.workspaceId,
      query.requestId,
      ADMINISTRATION_POLICY_PROPOSE_TOOL,
      ADMINISTRATION_POLICY_PROPOSE_TOOL
    )
  );
  if (query.callId) {
    const byId = findCapabilityCallByIdInTx(tx, query.callId);
    if (byId) matchedById.set(byId.call_id, byId);
  }

  if (matchedById.size === 0) {
    return { kind: 'absent' };
  }
  if (matchedById.size > 1) {
    return { kind: 'recovery_required', reason: 'multiple-matching-calls' };
  }
  const [row] = matchedById.values();
  if (!row) {
    return { kind: 'absent' };
  }
  if (!isBoundAdministrationCallRow(row)) {
    return {
      kind: 'recovery_required',
      reason: 'legacy-unbound-collision',
      callId: row.call_id,
    };
  }
  const verified = verifyBoundAdministrationCallRowInTx(tx, query.workspaceId, row);
  if (!verified.ok) {
    return {
      kind: 'recovery_required',
      reason: verified.reason,
      callId: row.call_id,
    };
  }
  const { call } = verified;
  if (call.status === 'running') {
    return {
      kind: 'recovery_required',
      reason: 'running-unsettled',
      callId: call.callId,
      call,
    };
  }
  if (isUncertainBoundStatus(call.status)) {
    return {
      kind: 'recovery_required',
      reason: 'uncertain-outcome',
      callId: call.callId,
      call,
    };
  }
  if (query.callId !== undefined && call.callId !== query.callId) {
    return { kind: 'conflict', call, mismatch: 'call-id' };
  }
  if (query.threadId !== undefined && call.threadId !== query.threadId) {
    return { kind: 'conflict', call, mismatch: 'thread-id' };
  }
  if (call.turnId !== query.turnId) {
    return { kind: 'conflict', call, mismatch: 'turn-id' };
  }
  if (call.stepOrdinal !== query.stepOrdinal) {
    return { kind: 'conflict', call, mismatch: 'step-ordinal' };
  }
  if (call.requestId !== query.requestId) {
    return { kind: 'conflict', call, mismatch: 'request-id' };
  }
  if (
    query.invocationInputHash !== undefined &&
    call.invocationInputHash !== query.invocationInputHash
  ) {
    return { kind: 'conflict', call, mismatch: 'invocation-input-hash' };
  }
  if (
    query.authorityActor !== undefined &&
    !isDeepStrictEqual(call.authorityActor, query.authorityActor)
  ) {
    return { kind: 'conflict', call, mismatch: 'authority-actor' };
  }
  if (query.agentId !== undefined && call.agentId !== query.agentId) {
    return { kind: 'conflict', call, mismatch: 'agent-id' };
  }
  return { kind: 'matched', call, terminal: true };
}

/**
 * Verifies an existing bound Administration Tool call row and its paired Audit evidence inside
 * a Workspace read/write transaction. Fails closed with `recovery_required` on missing, unbound,
 * damaged, or mismatched evidence.
 */
export function verifyBoundAdministrationToolCallInTx(
  tx: StorageReadTx,
  query: VerifyBoundAdministrationToolCallQuery
): BoundAdministrationToolCall {
  if (!query.workspaceId || !query.callId) {
    refuse('invalid_request', 'bound-verify-query', 'validate');
  }
  const row = findCapabilityCallByIdInTx(tx, query.callId);
  if (!row) {
    refuse('recovery_required', 'bound-call-missing');
  }
  const verified = verifyBoundAdministrationCallRowInTx(tx, query.workspaceId, row);
  if (!verified.ok) {
    refuse('recovery_required', verified.reason);
  }
  const { call } = verified;
  if (query.threadId !== undefined && call.threadId !== query.threadId) {
    refuse('recovery_required', 'bound-call-thread-mismatch');
  }
  if (query.turnId !== undefined && call.turnId !== query.turnId) {
    refuse('recovery_required', 'bound-call-turn-mismatch');
  }
  if (query.itemId !== undefined && call.itemId !== query.itemId) {
    refuse('recovery_required', 'bound-call-item-mismatch');
  }
  if (query.requestId !== undefined && call.requestId !== query.requestId) {
    refuse('recovery_required', 'bound-call-request-mismatch');
  }
  if (query.stepOrdinal !== undefined && call.stepOrdinal !== query.stepOrdinal) {
    refuse('recovery_required', 'bound-call-ordinal-mismatch');
  }
  if (
    query.invocationInputHash !== undefined &&
    call.invocationInputHash !== query.invocationInputHash
  ) {
    refuse('recovery_required', 'bound-call-hash-mismatch');
  }
  if (
    query.authorityActor !== undefined &&
    !isDeepStrictEqual(call.authorityActor, query.authorityActor)
  ) {
    refuse('recovery_required', 'bound-call-actor-mismatch');
  }
  if (query.agentId !== undefined && call.agentId !== query.agentId) {
    refuse('recovery_required', 'bound-call-agent-mismatch');
  }
  if (query.expectedStatus !== undefined) {
    const allowed =
      query.expectedStatus === 'terminal'
        ? call.status !== 'running'
        : Array.isArray(query.expectedStatus)
          ? query.expectedStatus.includes(call.status)
          : call.status === query.expectedStatus;
    if (!allowed) {
      refuse('recovery_required', 'bound-call-status-mismatch');
    }
  }
  return call;
}

/**
 * Inserts and attributes a brand-new bound Administration Tool call inside the History owner's
 * Workspace write transaction. Never returns an existing row: duplicates, collisions, or
 * uncertain prior rows refuse before insert.
 */
export function admitBoundAdministrationToolCallInTx(
  tx: StorageWriteTx,
  input: AdmitBoundAdministrationToolCallInput
): AdmittedBoundAdministrationToolCall {
  if (
    !input.workspaceId ||
    !input.threadId ||
    !input.turnId ||
    typeof input.stepOrdinal !== 'number' ||
    !Number.isSafeInteger(input.stepOrdinal) ||
    input.stepOrdinal < 1 ||
    typeof input.invocationInputHash !== 'string' ||
    !INVOCATION_INPUT_HASH_REGEX.test(input.invocationInputHash)
  ) {
    refuse('invalid_request', 'bound-admit-input', 'validate');
  }
  let requestId: string;
  let authorityActor: ActorRef;
  let delegatedBy: AuditEvent['delegatedBy'];
  try {
    requestId = RequestIdSchema.parse(input.requestId);
    authorityActor = ActorRefSchema.parse(input.authorityActor);
    delegatedBy =
      input.delegatedBy !== undefined ? DelegatedBySchema.parse(input.delegatedBy) : undefined;
  } catch (cause) {
    refuse('invalid_request', 'bound-admit-attribution', 'validate', cause);
  }
  if (
    authorityActor.kind === 'agent' &&
    input.agentId !== undefined &&
    input.agentId !== null &&
    input.agentId !== authorityActor.id
  ) {
    refuse('invalid_request', 'bound-admit-agent-mismatch', 'validate');
  }
  const agentId =
    input.agentId !== undefined
      ? input.agentId
      : authorityActor.kind === 'agent'
        ? authorityActor.id
        : null;
  const callId = input.callId ?? allocateEntityId('cap');
  const expectedItemId = serverCallItemId(callId);
  if (input.itemId !== undefined && input.itemId !== expectedItemId) {
    refuse('invalid_request', 'bound-admit-item-id-mismatch', 'validate');
  }
  const itemId = expectedItemId;
  const redactionClass = input.redactionClass ?? 'metadata';
  const summary = input.summary ?? 'Administration configuration proposal tool call.';
  assertNoUnsafeLedgerValue({ summary, redactionClass });

  let resolvedPolicySnapshotId: string | null = null;
  let resolvedAdmissionDecisionId: string | null = null;
  if (input.admissionProof) {
    if (input.admissionProof.kind === 'baseline') {
      if (input.decision) {
        refuse('invalid_request', 'admit-proof-conflicting-decision', 'validate');
      }
      if (!input.admissionProof.policySnapshotId || !input.admissionProof.enforcementPoint) {
        refuse('invalid_request', 'admit-proof-baseline-incomplete', 'validate');
      }
      resolvedPolicySnapshotId = input.admissionProof.policySnapshotId;
    } else {
      if (
        input.decision &&
        input.decision.decisionId !== input.admissionProof.admissionDecisionId
      ) {
        refuse('invalid_request', 'admit-proof-decision-mismatch', 'validate');
      }
      if (!input.admissionProof.admissionDecisionId) {
        refuse('invalid_request', 'admit-proof-decision-missing', 'validate');
      }
      resolvedAdmissionDecisionId = input.admissionProof.admissionDecisionId;
    }
  } else if (input.decision) {
    resolvedAdmissionDecisionId = input.decision.decisionId;
  }
  if (resolvedPolicySnapshotId !== null && resolvedAdmissionDecisionId !== null) {
    refuse('invalid_request', 'admit-proof-xor-violation', 'validate');
  }

  const startedAt = input.now ?? new Date().toISOString();
  let protocolCall: CapabilityCall;
  try {
    protocolCall = CapabilityCallSchema.parse({
      id: callId,
      owner: { kind: 'workspace', workspaceId: input.workspaceId },
      threadId: input.threadId,
      turnId: input.turnId,
      itemId,
      agentId,
      launchId: null,
      packageSnapshotId: null,
      schemaSnapshotId: null,
      runtimeOriginRef: null,
      runtimeCacheLineageRef: null,
      requestId,
      sourceIds: [],
      capabilityId: ADMINISTRATION_POLICY_PROPOSE_TOOL,
      status: 'running',
      summary,
      errorCode: null,
      startedAt,
      completedAt: null,
    });
  } catch (cause) {
    refuse('invalid_request', 'bound-admit-schema', 'validate', cause);
  }

  const existing = inspectBoundAdministrationToolCallInTx(tx, {
    workspaceId: input.workspaceId,
    turnId: input.turnId,
    stepOrdinal: input.stepOrdinal,
    requestId,
    ...(input.callId !== undefined ? { callId: input.callId } : {}),
    threadId: input.threadId,
    invocationInputHash: input.invocationInputHash,
    authorityActor,
    agentId,
  });
  if (existing.kind === 'recovery_required') {
    refuse('recovery_required', existing.reason);
  }
  if (existing.kind === 'conflict') {
    refuse('idempotency_key_conflict', `bound-admit-${existing.mismatch}`);
  }
  if (existing.kind === 'matched') {
    refuse('capability_call_conflict', 'bound-call-already-admitted');
  }

  const initialExtensionsJson =
    input.admissionProof?.kind === 'baseline'
      ? JSON.stringify(
          CanonicalCapabilityCallExtensionsSchema.parse({
            [ADMISSION_PROOF_EXTENSION_KEY]: AdmissionProofExtensionSchema.parse({
              policySnapshotId: input.admissionProof.policySnapshotId,
              enforcementPoint: input.admissionProof.enforcementPoint,
            }),
          })
        )
      : null;

  const hasProofColumns = hasCapabilityAdmissionProofColumnsInTx(tx);
  const insertion = hasProofColumns
    ? tx.run(
        `INSERT INTO capability_calls (
           schema_version,
           call_id,
           workspace_id,
           thread_id,
           turn_id,
           item_id,
           agent_id,
           launch_id,
           request_id,
           step_ordinal,
           invocation_input_hash,
           source_ids_json,
           capability_id,
           family,
           operation,
           status,
           summary,
           provider_ref,
           service_ref,
           redaction_class,
           error_code,
           started_at,
           completed_at,
           package_snapshot_id,
           schema_snapshot_id,
           runtime_origin_ref,
           runtime_cache_lineage_ref,
           system_prompt_digest,
           policy_snapshot_id,
           admission_decision_id,
           extensions_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, '[]', ?, ?, ?, 'running', ?, NULL, NULL, ?, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
        writeRetainedV1(protocolCall).schemaVersion,
        protocolCall.id,
        input.workspaceId,
        input.threadId,
        input.turnId,
        itemId,
        agentId,
        requestId,
        input.stepOrdinal,
        input.invocationInputHash,
        ADMINISTRATION_POLICY_PROPOSE_TOOL,
        ADMINISTRATION_POLICY_PROPOSE_FAMILY,
        ADMINISTRATION_POLICY_PROPOSE_TOOL,
        summary,
        redactionClass,
        startedAt,
        resolvedPolicySnapshotId,
        resolvedAdmissionDecisionId,
        initialExtensionsJson
      )
    : tx.run(
        `INSERT INTO capability_calls (
           schema_version,
           call_id,
           workspace_id,
           thread_id,
           turn_id,
           item_id,
           agent_id,
           launch_id,
           request_id,
           step_ordinal,
           invocation_input_hash,
           source_ids_json,
           capability_id,
           family,
           operation,
           status,
           summary,
           provider_ref,
           service_ref,
           redaction_class,
           error_code,
           started_at,
           completed_at,
           package_snapshot_id,
           schema_snapshot_id,
           runtime_origin_ref,
           runtime_cache_lineage_ref,
           system_prompt_digest,
           extensions_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, '[]', ?, ?, ?, 'running', ?, NULL, NULL, ?, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
        writeRetainedV1(protocolCall).schemaVersion,
        protocolCall.id,
        input.workspaceId,
        input.threadId,
        input.turnId,
        itemId,
        agentId,
        requestId,
        input.stepOrdinal,
        input.invocationInputHash,
        ADMINISTRATION_POLICY_PROPOSE_TOOL,
        ADMINISTRATION_POLICY_PROPOSE_FAMILY,
        ADMINISTRATION_POLICY_PROPOSE_TOOL,
        summary,
        redactionClass,
        startedAt,
        initialExtensionsJson
      );
  if (insertion.changes !== 1) {
    refuse('capability_call_conflict', 'bound-admit-not-inserted');
  }

  const auditEvent = prepareAuditEvent({
    action: 'capability.admit',
    actor: authorityActor,
    ...(delegatedBy ? { delegatedBy } : {}),
    ...(input.authentication ? { authentication: input.authentication } : {}),
    agentId,
    launchId: null,
    capabilityCallId: protocolCall.id,
    ...(resolvedAdmissionDecisionId ? { permissionDecisionId: resolvedAdmissionDecisionId } : {}),
    category: 'capability',
    itemId,
    now: new Date(startedAt),
    occurredAt: new Date(startedAt),
    outcome: 'unknown',
    requestId,
    resource: `capability:${ADMINISTRATION_POLICY_PROPOSE_TOOL}`,
    summary:
      'Administration configuration proposal tool call admitted; effect outcome is not yet known.',
    threadId: input.threadId,
    turnId: input.turnId,
    workspaceId: input.workspaceId,
  });
  appendAuditEvent(tx, auditEvent);

  if (input.decision) {
    recordProductPermissionDecisionInTx(tx, {
      ownerScope: 'workspace',
      workspaceId: input.workspaceId,
      decision: input.decision,
    });
  }

  return {
    inserted: true,
    call: {
      callId: protocolCall.id,
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      itemId,
      requestId,
      stepOrdinal: input.stepOrdinal,
      invocationInputHash: input.invocationInputHash,
      family: ADMINISTRATION_POLICY_PROPOSE_FAMILY,
      capabilityId: ADMINISTRATION_POLICY_PROPOSE_TOOL,
      operation: ADMINISTRATION_POLICY_PROPOSE_TOOL,
      status: 'running',
      errorCode: null,
      startedAt,
      completedAt: null,
      agentId,
      summary,
      redactionClass,
      admitAuditEventId: auditEvent.id,
      authorityActor,
      ...(delegatedBy ? { delegatedBy } : {}),
      ...(input.authentication ? { authentication: input.authentication } : {}),
      finishAuditEventId: null,
      finishAuditOutcome: null,
    },
  };
}

/**
 * Conditionally settles one verified running bound Administration Tool call inside the History
 * owner's Workspace write transaction and appends its linked `capability.finish` Audit atomically.
 * Refuses already-terminal, uncertain, damaged, or attribution-mismatched rows.
 */
export function finishBoundAdministrationToolCallInTx(
  tx: StorageWriteTx,
  input: FinishBoundAdministrationToolCallInput
): BoundAdministrationToolCall {
  const parsedStatus = TerminalStatusSchema.safeParse(input.status);
  if (
    !parsedStatus.success ||
    !input.workspaceId ||
    !input.callId ||
    !input.threadId ||
    !input.turnId ||
    !input.itemId ||
    !RequestIdSchema.safeParse(input.requestId).success ||
    typeof input.stepOrdinal !== 'number' ||
    !Number.isSafeInteger(input.stepOrdinal) ||
    input.stepOrdinal < 1 ||
    typeof input.invocationInputHash !== 'string' ||
    !INVOCATION_INPUT_HASH_REGEX.test(input.invocationInputHash) ||
    input.itemId !== serverCallItemId(input.callId)
  ) {
    refuse('invalid_request', 'bound-finish-input', 'validate');
  }
  const status = parsedStatus.data;
  const errorCode = input.errorCode ?? null;
  if (status === 'succeeded' && errorCode !== null) {
    refuse('invalid_request', 'bound-finish-succeeded-error', 'validate');
  }
  if (input.summary != null) {
    assertNoUnsafeLedgerValue({ summary: input.summary });
  }

  const row = findCapabilityCallByIdInTx(tx, input.callId);
  if (!row || row.workspace_id !== input.workspaceId) {
    refuse('capability_call_not_found', 'bound-finish-call-missing');
  }
  if (!isBoundAdministrationCallRow(row)) {
    refuse('recovery_required', 'legacy-unbound-collision');
  }
  const verified = verifyBoundAdministrationCallRowInTx(tx, input.workspaceId, row);
  if (!verified.ok) {
    refuse('recovery_required', verified.reason);
  }
  const { call } = verified;
  if (isUncertainBoundStatus(call.status)) {
    refuse('recovery_required', 'bound-call-already-uncertain');
  }
  if (call.status !== 'running') {
    refuse('capability_call_conflict', 'bound-call-already-finished');
  }
  if (
    call.threadId !== input.threadId ||
    call.turnId !== input.turnId ||
    call.itemId !== input.itemId ||
    call.requestId !== input.requestId ||
    call.stepOrdinal !== input.stepOrdinal ||
    call.invocationInputHash !== input.invocationInputHash ||
    (input.authorityActor !== undefined &&
      !isDeepStrictEqual(call.authorityActor, input.authorityActor))
  ) {
    refuse('capability_call_conflict', 'bound-finish-attribution-mismatch');
  }

  const completedAt = input.now ?? new Date().toISOString();
  try {
    capabilityCallFromRow(
      {
        ...row,
        status,
        error_code: errorCode,
        completed_at: completedAt,
      },
      false
    );
  } catch (cause) {
    refuse('invalid_request', 'bound-finish-state', 'validate', cause);
  }

  const updated = tx.run(
    `UPDATE capability_calls
     SET status = ?, error_code = ?, completed_at = ?
     WHERE call_id = ?
       AND workspace_id = ?
       AND thread_id = ?
       AND turn_id = ?
       AND item_id = ?
       AND request_id = ?
       AND step_ordinal = ?
       AND invocation_input_hash = ?
       AND family = ?
       AND capability_id = ?
       AND operation = ?
       AND status = 'running'
       AND completed_at IS NULL`,
    status,
    errorCode,
    completedAt,
    call.callId,
    call.workspaceId,
    call.threadId,
    call.turnId,
    call.itemId,
    call.requestId,
    call.stepOrdinal,
    call.invocationInputHash,
    ADMINISTRATION_POLICY_PROPOSE_FAMILY,
    ADMINISTRATION_POLICY_PROPOSE_TOOL,
    ADMINISTRATION_POLICY_PROPOSE_TOOL
  );
  if (updated.changes !== 1) {
    refuse('capability_call_conflict', 'bound-call-concurrent-finish');
  }

  const nowDate = new Date(completedAt);
  const auditEvent = prepareAuditEvent({
    action: 'capability.finish',
    actor: call.authorityActor,
    ...(call.delegatedBy ? { delegatedBy: call.delegatedBy } : {}),
    ...(call.authentication ? { authentication: call.authentication } : {}),
    agentId: call.agentId,
    launchId: null,
    capabilityCallId: call.callId,
    category: 'capability',
    errorCode,
    itemId: call.itemId,
    now: nowDate,
    occurredAt: nowDate,
    outcome: capabilityAuditOutcome(status),
    requestId: call.requestId,
    resource: `capability:${ADMINISTRATION_POLICY_PROPOSE_TOOL}`,
    severity: capabilityAuditSeverity(status),
    summary: input.summary ?? capabilityAuditSummary(status, row, errorCode, {}),
    threadId: call.threadId,
    turnId: call.turnId,
    workspaceId: call.workspaceId,
  });
  appendAuditEvent(tx, auditEvent);

  return {
    ...call,
    status,
    errorCode,
    completedAt,
    finishAuditEventId: auditEvent.id,
    finishAuditOutcome: auditEvent.outcome,
  };
}

/**
 * Links a running call to the Item of the request that holds it, and to the request id that the
 * caller used for it. The link tells a repeat of the call which request it already has.
 */
export function linkCapabilityCallInTx(
  tx: StorageWriteTx,
  callId: string,
  link: { readonly itemId: string; readonly requestId?: string | undefined }
): void {
  const existing = findCapabilityCallByIdInTx(tx, callId);
  if (existing && isBoundAdministrationCallRow(existing)) {
    refuse('capability_call_conflict', 'bound-call-generic-link-forbidden');
  }
  const { changes } = tx.run(
    `UPDATE capability_calls SET item_id = ?, request_id = COALESCE(request_id, ?)
     WHERE call_id = ? AND status = 'running' AND item_id IS NULL`,
    link.itemId,
    link.requestId ?? null,
    callId
  );
  if (changes !== 1) refuse('capability_call_conflict', 'call-link');
}

/** Clears item linkage on a running capability call inside a write transaction. */
export function clearCapabilityCallItemInTx(tx: StorageWriteTx, callId: string): void {
  const existing = findCapabilityCallByIdInTx(tx, callId);
  if (existing && isBoundAdministrationCallRow(existing)) {
    refuse('capability_call_conflict', 'bound-call-generic-clear-forbidden');
  }
  tx.run(
    "UPDATE capability_calls SET item_id = NULL WHERE call_id = ? AND status = 'running'",
    callId
  );
}

/** Marks one capability call terminal and appends its linked `capability.finish` audit atomically. */
export function finishCapabilityCallInTx(
  tx: StorageWriteTx,
  scope: 'core' | 'workspace',
  workspaceId: string | null,
  input: {
    readonly callId: string;
    readonly status: z.infer<typeof TerminalStatusSchema>;
    readonly errorCode?: string | null | undefined;
    readonly upstreamHttpStatus?: number | undefined;
    readonly refusedResultBytes?: number | undefined;
    readonly deliveredKnowledgeAnswer?: string | undefined;
    readonly actionReceipt?: ActionReceiptExtension | undefined;
    readonly auditLineage?: CapabilityAuditLineage | undefined;
    readonly clearItem?: boolean | undefined;
    readonly now?: string | undefined;
  }
): void {
  const completedAt = input.now ?? new Date().toISOString();
  const nowDate = new Date(completedAt);
  const call = findCapabilityCallByIdInTx(tx, input.callId);
  if (
    !call ||
    (scope === 'workspace'
      ? !workspaceId || call.workspace_id !== workspaceId
      : call.workspace_id !== null)
  ) {
    refuse('capability_call_not_found', 'finish-call-missing');
  }
  // Bound Administration Tool calls must settle atomically with their paired History Item.
  if (isBoundAdministrationCallRow(call)) {
    refuse('capability_call_conflict', 'bound-call-generic-finish-forbidden');
  }
  if (call.completed_at) {
    return;
  }
  if (call.family === 'mcp' && call.operation === 'action.call' && input.status === 'succeeded') {
    const settled = input.actionReceipt;
    if (!settled || (settled.result === undefined && !settled.resultOmitted))
      refuse('recovery_required', 'missing-action-result');
    const initial = validateActionReceiptExtension(
      JSON.parse(call.extensions_json ?? '{}')[ACTION_RECEIPT_EXTENSION_KEY],
      'read'
    );
    if (
      initial.argumentsDigest !== settled.argumentsDigest ||
      !isDeepStrictEqual(initial.targetKey, settled.targetKey) ||
      !isDeepStrictEqual(initial.actorRef, settled.actorRef)
    )
      refuse('recovery_required', 'contradictory-action-result');
  }
  if (input.clearItem) {
    clearCapabilityCallItemInTx(tx, input.callId);
  }
  const itemId = input.clearItem ? null : call.item_id;
  const extensions =
    input.deliveredKnowledgeAnswer === undefined && input.actionReceipt === undefined
      ? call.extensions_json
      : JSON.stringify(
          CanonicalCapabilityCallExtensionsSchema.parse({
            ...(call.extensions_json ? JSON.parse(call.extensions_json) : {}),
            ...(input.deliveredKnowledgeAnswer === undefined
              ? {}
              : { 'openkit.knowledge/delivery': { answer: input.deliveredKnowledgeAnswer } }),
            ...(input.actionReceipt === undefined
              ? {}
              : {
                  [ACTION_RECEIPT_EXTENSION_KEY]: validateActionReceiptExtension(
                    input.actionReceipt,
                    'write'
                  ),
                }),
          })
        );
  capabilityCallFromRow(
    {
      ...call,
      item_id: itemId,
      completed_at: completedAt,
      error_code: input.errorCode ?? null,
      status: input.status,
      extensions_json: extensions,
    },
    scope !== 'workspace'
  );
  const result = tx.run(
    `UPDATE capability_calls
     SET status = ?, error_code = ?, completed_at = ?, extensions_json = ?
     WHERE call_id = ? AND completed_at IS NULL`,
    input.status,
    input.errorCode ?? null,
    completedAt,
    extensions,
    input.callId
  );
  if (result.changes !== 1) {
    refuse('capability_call_conflict', 'concurrent-finish');
  }
  const admittedAttribution = readCapabilityAdmissionAttributionInTx(tx, call.call_id);
  const auditRequestId =
    call.request_id ??
    admittedAttribution.requestId ??
    (input.auditLineage === undefined
      ? null
      : RequestIdSchema.parse(input.auditLineage.commandRequestId));
  const auditEvent = prepareAuditEvent({
    action: 'capability.finish',
    ...admittedAttribution,
    agentId: call.agent_id,
    launchId: call.launch_id,
    capabilityCallId: call.call_id,
    category: 'capability',
    errorCode: input.errorCode ?? null,
    itemId,
    now: nowDate,
    occurredAt: nowDate,
    outcome: capabilityAuditOutcome(input.status),
    requestId: auditRequestId,
    resource: `capability:${call.capability_id}`,
    severity: capabilityAuditSeverity(input.status),
    summary: capabilityAuditSummary(input.status, call, input.errorCode ?? null, input),
    threadId: call.thread_id,
    turnId: call.turn_id,
    workspaceId: scope === 'workspace' ? call.workspace_id : null,
  });
  appendAuditEvent(tx, auditEvent);
}

/** Stamps the observed MCP schema snapshot id on a running capability call inside a write transaction. */
export function stampCapabilityCallSchemaSnapshotInTx(
  tx: StorageWriteTx,
  callId: string,
  schemaSnapshotId: string
): void {
  const call = findCapabilityCallByIdInTx(tx, callId);
  if (call && isBoundAdministrationCallRow(call)) {
    refuse('capability_call_conflict', 'bound-call-generic-update-forbidden');
  }
  const parsed = CapabilityCallSchema.shape.schemaSnapshotId.unwrap().parse(schemaSnapshotId);
  if (call?.schema_snapshot_id === parsed) return;
  const result = tx.run(
    `UPDATE capability_calls
     SET schema_snapshot_id = ?
     WHERE call_id = ? AND status = 'running' AND schema_snapshot_id IS NULL`,
    parsed,
    callId
  );
  if (result.changes === 1) return;
  const stored = findCapabilityCallByIdInTx(tx, callId);
  if (stored?.schema_snapshot_id !== parsed) {
    refuse('capability_call_conflict', 'schema-snapshot-conflict');
  }
}

/** Stamps the pre-adapter LLM system-prompt digest on an existing eligible LLM call in a write tx. */
export function persistLlmCapabilityCallSystemPromptDigestInTx(
  tx: StorageWriteTx,
  callId: string,
  systemPromptDigest: string
): void {
  const parsed = SystemPromptDigestSchema.parse(systemPromptDigest);
  const retainedCall = tx.get<{ schema_version: number }>(
    `SELECT schema_version FROM capability_calls
     WHERE call_id = ? AND family = 'llm'
       AND capability_id IN ('llm.chat_completions', 'llm.responses')`,
    callId
  );
  if (retainedCall) readRetainedV1({ schemaVersion: retainedCall.schema_version }, () => undefined);
  const result = tx.run(
    `UPDATE capability_calls
     SET system_prompt_digest = ?
     WHERE call_id = ?
       AND family = 'llm'
       AND capability_id IN ('llm.chat_completions', 'llm.responses')`,
    parsed,
    callId
  );
  if (result.changes !== 1) {
    refuse('capability_call_not_found', 'system-prompt-digest-target');
  }
}

/** Appends or settles one Gateway route lineage entry atomically on a running capability call. */
export function writeGatewayRouteLineageInTx(
  tx: StorageWriteTx,
  input: {
    readonly callId: string;
    readonly logicalModelId: string;
    readonly entry: GatewayRouteLineageEntry;
    readonly entryIndex?: number | undefined;
  }
): number {
  const row = findCapabilityCallByIdInTx(tx, input.callId);
  if (row && isBoundAdministrationCallRow(row)) {
    refuse('capability_call_conflict', 'bound-call-generic-update-forbidden');
  }
  if (!row || row.status !== 'running') {
    refuse('capability_call_conflict', 'route-lineage-requires-running');
  }
  const extensions = CanonicalCapabilityCallExtensionsSchema.parse(
    row.extensions_json === null ? {} : JSON.parse(row.extensions_json)
  );
  const lineage = extensions['openkit.gateway/routeLineage'] ?? {
    logicalModelId: input.logicalModelId,
    entries: [],
  };
  if (lineage.logicalModelId !== input.logicalModelId) {
    refuse('capability_call_conflict', 'route-lineage-model-mismatch');
  }
  const index = input.entryIndex ?? lineage.entries.length;
  if (index > lineage.entries.length || index < 0) {
    refuse('capability_call_conflict', 'route-lineage-index');
  }
  lineage.entries[index] = GatewayRouteLineageEntrySchema.parse(input.entry);
  extensions['openkit.gateway/routeLineage'] = lineage;
  const selectedProvider =
    input.entry.kind === 'attempt' && input.entry.providerProfileId
      ? input.entry.providerProfileId
      : row.provider_ref;
  tx.run(
    'UPDATE capability_calls SET extensions_json = ?, provider_ref = ? WHERE call_id = ?',
    JSON.stringify(extensions),
    selectedProvider,
    input.callId
  );
  if (hasCallRouteEntriesTableInTx(tx)) {
    const routeEntry = lineage.entries[index]!;
    const outcome =
      routeEntry.kind === 'attempt'
        ? (routeEntry.failureKind ?? 'succeeded')
        : (routeEntry.unavailableReason ?? routeEntry.failureKind ?? null);
    const sourceRef = routeEntry.providerProfileId ?? null;
    tx.run(
      `INSERT INTO call_route_entries (call_id, ordinal, kind, route_member_id, outcome, source_ref)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(call_id, ordinal) DO UPDATE SET
         kind = excluded.kind,
         route_member_id = excluded.route_member_id,
         outcome = excluded.outcome,
         source_ref = excluded.source_ref`,
      input.callId,
      index,
      routeEntry.kind,
      routeEntry.routeMemberId,
      outcome,
      sourceRef
    );
  }
  return index;
}

/** Updates worker cache lineage fields on an existing capability call inside a write transaction. */
export function writeCapabilityCallCacheInTx(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId?: string | undefined;
    readonly callId: string;
    readonly runtimeCacheLineageRef: string | null;
    readonly summary: string;
  }
): void {
  const retainedCall = input.workspaceId
    ? tx.get<{
        schema_version: number;
        step_ordinal?: number | null;
        invocation_input_hash?: string | null;
      }>(
        'SELECT schema_version, step_ordinal, invocation_input_hash FROM capability_calls WHERE call_id = ? AND workspace_id = ?',
        input.callId,
        input.workspaceId
      )
    : tx.get<{
        schema_version: number;
        step_ordinal?: number | null;
        invocation_input_hash?: string | null;
      }>(
        'SELECT schema_version, step_ordinal, invocation_input_hash FROM capability_calls WHERE call_id = ?',
        input.callId
      );
  if (!retainedCall) {
    refuse('capability_call_not_found', 'cache-call-missing');
  }
  readRetainedV1({ schemaVersion: retainedCall.schema_version }, () => undefined);
  if (isBoundAdministrationCallRow(retainedCall)) {
    refuse('capability_call_conflict', 'bound-call-generic-update-forbidden');
  }
  tx.run(
    'UPDATE capability_calls SET runtime_cache_lineage_ref = ?, summary = ? WHERE call_id = ?',
    input.runtimeCacheLineageRef,
    input.summary,
    input.callId
  );
}

interface RawOutputCallRow {
  schema_version: number;
  call_id: string;
  status: string;
  extensions_json: string | null;
}

interface RawOutputComponent {
  row: RawOutputCallRow;
  extensions: Record<string, unknown>;
  state: z.infer<typeof WorkerRawOutputStateSchema>;
}

function readRawOutputComponentsInTx(
  tx: StorageReadTx,
  scope: WorkerRawOutputScope
): RawOutputComponent[] {
  const rows = tx.all<RawOutputCallRow>(
    `SELECT schema_version, call_id, status,
      CASE WHEN length(CAST(extensions_json AS BLOB)) <= ? THEN extensions_json ELSE NULL END AS extensions_json
      FROM capability_calls WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
      AND service_ref = 'worker-inference-gateway' AND family = 'llm'`,
    WORKER_RAW_OUTPUT_EXTENSION_BYTES,
    scope.workspaceId,
    scope.threadId,
    scope.turnId
  );
  const result: RawOutputComponent[] = [];
  let bytes = 0;
  for (const row of rows) {
    readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
    if (!row.extensions_json) refuse('worker_raw_output_authority', 'raw-output-missing');
    bytes += Buffer.byteLength(row.extensions_json);
    if (bytes > 8 * 1024 * 1024) refuse('worker_raw_output_authority', 'raw-output-bytes');
    try {
      const extensions = JSON.parse(row.extensions_json) as Record<string, unknown>;
      if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) {
        refuse('worker_raw_output_authority', 'raw-output-extensions');
      }
      const state = WorkerRawOutputStateSchema.parse(extensions[WORKER_RAW_OUTPUT_NAMESPACE]);
      result.push({ row, extensions, state });
    } catch (cause) {
      if (cause instanceof StorageOperationRefusalError) throw cause;
      refuse('worker_raw_output_authority', 'raw-output-parse', 'execute', cause);
    }
  }
  return result;
}

function writeRawOutputComponentInTx(tx: StorageWriteTx, component: RawOutputComponent): void {
  component.extensions[WORKER_RAW_OUTPUT_NAMESPACE] = WorkerRawOutputStateSchema.parse(
    component.state
  );
  const encoded = JSON.stringify(component.extensions);
  if (Buffer.byteLength(encoded) > WORKER_RAW_OUTPUT_EXTENSION_BYTES) {
    refuse('worker_raw_output_authority', 'raw-output-size');
  }
  tx.run(
    'UPDATE capability_calls SET extensions_json = ? WHERE call_id = ?',
    encoded,
    component.row.call_id
  );
}

/** Initializes the empty raw-output proof namespace on one freshly started running Worker LLM call. */
export function initializeWorkerRawOutputInTx(
  tx: StorageWriteTx,
  workspaceId: string,
  callId: string
): void {
  const row = tx.get<RawOutputCallRow>(
    `SELECT schema_version, call_id, status, extensions_json
     FROM capability_calls
     WHERE call_id = ? AND workspace_id = ? AND service_ref = 'worker-inference-gateway' AND family = 'llm'`,
    callId,
    workspaceId
  );
  if (row) readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
  if (!row || row.status !== 'running') {
    refuse('worker_raw_output_authority', 'raw-output-init-target');
  }
  let extensions: Record<string, unknown>;
  try {
    extensions =
      row.extensions_json === null
        ? {}
        : (JSON.parse(row.extensions_json) as Record<string, unknown>);
  } catch (cause) {
    refuse('worker_raw_output_authority', 'raw-output-init-json', 'execute', cause);
  }
  if (
    !extensions ||
    typeof extensions !== 'object' ||
    Array.isArray(extensions) ||
    WORKER_RAW_OUTPUT_NAMESPACE in extensions
  ) {
    refuse('worker_raw_output_authority', 'raw-output-init-conflict');
  }
  writeRawOutputComponentInTx(tx, {
    row,
    extensions,
    state: { byteLength: 0, coverage: 'pending', positions: {} },
  });
}

/** Reads the exact Turn raw-output aggregate inside an open storage transaction. */
export function readWorkerRawOutputInTx(
  tx: StorageReadTx,
  scope: WorkerRawOutputScope
): { readonly rawOutputBytes: number; readonly exhausted: boolean } {
  const all = readRawOutputComponentsInTx(tx, scope);
  if (
    all.some(
      (c) =>
        c.state.coverage === 'unavailable' ||
        c.row.status === 'unknown' ||
        (c.state.coverage === 'pending' && c.row.status !== 'running')
    )
  ) {
    refuse('worker_raw_output_authority', 'raw-output-unavailable');
  }
  const rawOutputBytes = all.reduce((sum, c) => sum + c.state.byteLength, 0);
  if (!Number.isSafeInteger(rawOutputBytes)) {
    refuse('worker_raw_output_authority', 'raw-output-overflow');
  }
  return { rawOutputBytes, exhausted: rawOutputBytes > MAX_WORKER_RAW_OUTPUT_BYTES };
}

/** Commits one or more source-attempt/part watermarks and returns the Turn-wide total. */
export function observeWorkerRawOutputInTx(
  tx: StorageWriteTx,
  scope: WorkerRawOutputScope,
  callId: string,
  positions: readonly WorkerRawOutputPosition[]
): { readonly rawOutputBytes: number; readonly exhausted: boolean; readonly chargedBytes: number } {
  for (const position of positions) {
    try {
      assertWorkerRawOutputPosition(position);
    } catch (cause) {
      refuse('worker_raw_output_authority', 'raw-output-position', 'validate', cause);
    }
  }
  const all = readRawOutputComponentsInTx(tx, scope);
  const component = all.find((c) => c.row.call_id === callId);
  if (
    !component ||
    all.some(
      (c) =>
        c.state.coverage === 'unavailable' ||
        c.row.status === 'unknown' ||
        (c.state.coverage === 'pending' && c.row.status !== 'running')
    )
  ) {
    refuse('worker_raw_output_authority', 'raw-output-observe-authority');
  }
  let totalCharged = 0;
  for (const position of positions) {
    const key = sha256Hex(JSON.stringify([position.attemptId, position.partId, position.field]));
    const previous = component.state.positions[key] ?? 0;
    if (position.fromBytePosition > previous) {
      refuse('worker_raw_output_authority', 'raw-output-gap');
    }
    const chargedBytes = Math.max(0, position.bytePosition - previous);
    if (chargedBytes && component.state.coverage !== 'pending') {
      refuse('worker_raw_output_authority', 'raw-output-settled');
    }
    if (chargedBytes) {
      component.state.positions[key] = position.bytePosition;
      component.state.byteLength += chargedBytes;
      totalCharged += chargedBytes;
    }
  }
  writeRawOutputComponentInTx(tx, component);
  const rawOutputBytes = all.reduce((sum, c) => sum + c.state.byteLength, 0);
  if (!Number.isSafeInteger(rawOutputBytes)) {
    refuse('worker_raw_output_authority', 'raw-output-overflow');
  }
  return {
    rawOutputBytes,
    exhausted: rawOutputBytes > MAX_WORKER_RAW_OUTPUT_BYTES,
    chargedBytes: totalCharged,
  };
}

/** Marks the existing component unavailable without deleting its measured byte positions. */
export function invalidateWorkerRawOutputInTx(
  tx: StorageWriteTx,
  scope: WorkerRawOutputScope,
  callId: string
): void {
  const component = readRawOutputComponentsInTx(tx, scope).find((c) => c.row.call_id === callId);
  if (!component) refuse('worker_raw_output_authority', 'raw-output-invalidate-missing');
  component.state.coverage = 'unavailable';
  writeRawOutputComponentInTx(tx, component);
}

/** Seals a pending raw-output proof once native sources settle. */
export function settleWorkerRawOutputInTx(
  tx: StorageWriteTx,
  scope: WorkerRawOutputScope,
  callId: string,
  complete: boolean
): void {
  const component = readRawOutputComponentsInTx(tx, scope).find((c) => c.row.call_id === callId);
  if (!component) refuse('worker_raw_output_authority', 'raw-output-settle-missing');
  if (component.state.coverage === 'pending') {
    component.state.coverage = complete ? 'complete' : 'unavailable';
    writeRawOutputComponentInTx(tx, component);
  }
}

/** Checks final raw-output coverage before Turn completion admission. */
export function assertWorkerRawOutputFinalStatusInTx(
  tx: StorageReadTx,
  scope: WorkerRawOutputScope,
  completion: boolean
): void {
  const all = readRawOutputComponentsInTx(tx, scope);
  if (all.some((c) => c.row.status === 'running')) {
    refuse('worker_raw_output_pending', 'raw-output-final-pending');
  }
  if (
    completion &&
    (all.some((c) => c.state.coverage !== 'complete' || c.row.status === 'unknown') ||
      all.reduce((sum, c) => sum + c.state.byteLength, 0) > MAX_WORKER_RAW_OUTPUT_BYTES)
  ) {
    refuse('worker_raw_output_authority', 'raw-output-final-incomplete');
  }
}

/** How a call ends that a prior process left behind. Nobody can say what became of it. */
const LEFT_BEHIND = {
  status: 'unknown',
  errorCode: 'capability_call_recovered_after_restart',
  shown: {
    arguments: null,
    result: null,
    error: 'Core stopped before this call ended. It is not known whether the call took effect.',
  },
} as const;

/** The non-terminal calls of one database. At the start of Core a prior process left them behind. */
function readRunningCallsInTx(
  tx: StorageReadTx,
  scope: 'core' | 'workspace',
  workspaceId: string | null
): CapabilityCallRow[] {
  return scope === 'workspace'
    ? tx.all<CapabilityCallRow>(
        "SELECT * FROM capability_calls WHERE status = 'running' AND workspace_id = ?",
        workspaceId
      )
    : tx.all<CapabilityCallRow>(
        "SELECT * FROM capability_calls WHERE status = 'running' AND workspace_id IS NULL"
      );
}

/** Reads the open paired `tool-call` Item of a running bound Administration Tool call, if still Open. */
function boundAdministrationCallRecoveryItem(
  ctx: Pick<StorageReadContext, 'tx' | 'dataRoot'>,
  workspaceId: string,
  call: CapabilityCallRow
): Extract<Item, { readonly type: 'tool-call' }> | null {
  if (!isBoundAdministrationCallRow(call) || !call.item_id || !call.thread_id || !call.turn_id) {
    return null;
  }
  const stored = readStoredItem(ctx.tx, call.item_id);
  if (!stored || stored.turn_id !== call.turn_id || stored.thread_id !== call.thread_id) {
    return null;
  }
  const owner = { kind: 'workspace' as const, workspaceId };
  const contentRoot = ctx.dataRoot ? contentMount(ctx.dataRoot, owner).root : null;
  let item: Item;
  try {
    item = decodeStoredItem({ tx: ctx.tx, owner, contentRoot }, stored);
  } catch {
    return null;
  }
  if (
    item.type !== 'tool-call' ||
    item.causationId !== call.call_id ||
    retainedItemState[item.status] !== 'Open'
  ) {
    return null;
  }
  return item;
}

/**
 * Closes one running bound Administration Tool call after restart as `unknown` and seals its
 * paired open `tool-call` Item as `failed` (`Incomplete`) in the same transaction. Never reopens
 * a sealed Item, never creates a replacement Item, and never invents success.
 */
function recoverRunningBoundAdministrationCallInTx(
  ctx: ItemWriteContext,
  workspaceId: string,
  call: CapabilityCallRow,
  completedAt: string
): void {
  const effectiveCompletedAt =
    call.started_at && Date.parse(completedAt) < Date.parse(call.started_at)
      ? call.started_at
      : completedAt;
  const openItem = boundAdministrationCallRecoveryItem(ctx, workspaceId, call);
  if (openItem) {
    const owner = { kind: 'workspace' as const, workspaceId };
    const contentRoot = ctx.dataRoot ? contentMount(ctx.dataRoot, owner).root : null;
    sealInterruptedItem(
      { tx: ctx.tx, owner, contentRoot, requestId: null, now: effectiveCompletedAt },
      { ...openItem, error: openItem.error ?? LEFT_BEHIND.shown.error } as Item
    );
  }
  const updated = ctx.tx.run(
    `UPDATE capability_calls
     SET status = 'unknown', error_code = ?, completed_at = ?
     WHERE call_id = ? AND workspace_id = ? AND status = 'running' AND completed_at IS NULL`,
    LEFT_BEHIND.errorCode,
    effectiveCompletedAt,
    call.call_id,
    workspaceId
  );
  if (updated.changes !== 1) {
    refuse('capability_call_conflict', 'bound-call-concurrent-recovery');
  }
  const admittedAttribution = readCapabilityAdmissionAttributionInTx(ctx.tx, call.call_id);
  const nowDate = new Date(effectiveCompletedAt);
  const auditEvent = prepareAuditEvent({
    action: 'capability.finish',
    ...admittedAttribution,
    agentId: call.agent_id,
    launchId: call.launch_id,
    capabilityCallId: call.call_id,
    category: 'capability',
    errorCode: LEFT_BEHIND.errorCode,
    itemId: call.item_id,
    now: nowDate,
    occurredAt: nowDate,
    outcome: 'unknown',
    requestId: call.request_id ?? admittedAttribution.requestId,
    resource: `capability:${call.capability_id}`,
    severity: 'warning',
    summary: capabilityAuditSummary('unknown', call, LEFT_BEHIND.errorCode, {}),
    threadId: call.thread_id,
    turnId: call.turn_id,
    workspaceId,
  });
  appendAuditEvent(ctx.tx, auditEvent);
}

/** Terminates non-terminal capability calls left behind by a prior process inside a write tx. */
export function recoverRunningCapabilityCallsInTx(
  ctx: ItemWriteContext,
  scope: 'core' | 'workspace',
  workspaceId: string | null,
  now?: string
): number {
  const calls = readRunningCallsInTx(ctx.tx, scope, workspaceId);
  const completedAt = now ?? new Date().toISOString();
  for (const call of calls) {
    if (scope === 'workspace' && workspaceId && isBoundAdministrationCallRow(call)) {
      recoverRunningBoundAdministrationCallInTx(ctx, workspaceId, call, completedAt);
      continue;
    }
    const end = { ...LEFT_BEHIND, callId: call.call_id, now: completedAt };
    showServerCallInTx(ctx, end);
    finishCapabilityCallInTx(ctx.tx, scope, workspaceId, end);
  }
  return calls.length;
}

type ItemWriteContext = Pick<StorageWriteContext, 'tx' | 'dataRoot'>;
interface ShownEnd {
  readonly callId: string;
  readonly status: z.infer<typeof TerminalStatusSchema>;
  readonly errorCode?: string | null | undefined;
  readonly shown?: ShownCall | undefined;
  readonly now?: string | undefined;
}

/** Stores the Item of a call to a tool server of the team, and links the call to it. */
function showServerCallInTx({ tx, dataRoot }: ItemWriteContext, end: ShownEnd): void {
  const now = end.now ?? new Date().toISOString();
  const call = findCapabilityCallByIdInTx(tx, end.callId);
  const item = serverCallItem(tx, call, end, end.shown, now);
  if (!item) return;
  const { owner } = item;
  const contentRoot = dataRoot ? contentMount(dataRoot, owner).root : null;
  putItems({ tx, owner, contentRoot, requestId: null, now }, item.turnId, [item]);
  linkCapabilityCallInTx(tx, end.callId, { itemId: item.id });
}

/** The Items that the end of these calls stores. */
function serverCallEffects(tx: StorageReadTx, ends: readonly ShownEnd[]): LifecycleEffect[] {
  return ends.flatMap((end) => {
    const call = findCapabilityCallByIdInTx(tx, end.callId);
    const item = serverCallItem(tx, call, end, undefined, '');
    return item
      ? [
          {
            object: 'Item' as const,
            subjectKey: { id: item.id },
            endsIn: [retainedItemState[item.status]],
          },
        ]
      : [];
  });
}

function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Selects complete definitions and stable Tool order; canonicalJsonText owns member order. */
export function canonicalMcpToolSchemas(
  tools: Array<{
    inputSchema: Record<string, unknown>;
    name: string;
    description?: string | undefined;
  }>
): Array<{ inputSchema: Record<string, unknown>; name: string; description?: string | undefined }> {
  return tools
    .map((tool) => ({
      inputSchema: tool.inputSchema,
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
    }))
    .sort((left, right) => compareOrdinal(left.name, right.name));
}

function readStoredMcpToolsV1(row: {
  readonly schemaVersion: unknown;
  readonly tools_json: string;
  readonly content_digest: string;
}): z.infer<typeof StoredMcpToolV1Schema>[] {
  return readRetainedV1(row, () => {
    if (sha256Hex(row.tools_json) !== row.content_digest) {
      throw new Error('MCP schema snapshot retained content digest mismatch.');
    }
    return z.array(StoredMcpToolV1Schema).parse(JSON.parse(row.tools_json));
  });
}

/** Find live definitions by their content. A retained snapshot's ID is opaque. */
export function readLiveMcpSchemaByDigestInTx(
  tx: StorageReadTx,
  workspaceId: string,
  catalogEntryId: string,
  contentDigest: string
): Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null {
  const row = tx.get<{
    schemaVersion: unknown;
    snapshot_id: string;
    content_digest: string;
    tools_json: string;
  }>(
    `SELECT schema_version AS schemaVersion, snapshot_id, content_digest, tools_json
     FROM mcp_tool_schema_snapshots
     WHERE workspace_id = ? AND catalog_entry_id = ? AND source = 'live' AND content_digest = ?`,
    workspaceId,
    catalogEntryId,
    contentDigest
  );
  return row ? { schemaSnapshotId: row.snapshot_id, tools: readStoredMcpToolsV1(row) } : null;
}

/** Reads one kept list of definitions, or null when it is not kept any more. */
export function readRetainedMcpSchemaInTx(
  tx: StorageReadTx,
  workspaceId: string,
  catalogEntryId: string,
  schemaSnapshotId: string
): Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null {
  const row = tx.get<{
    schemaVersion: unknown;
    snapshot_id: string;
    content_digest: string;
    tools_json: string;
  }>(
    `SELECT schema_version AS schemaVersion, snapshot_id, content_digest, tools_json
     FROM mcp_tool_schema_snapshots
     WHERE workspace_id = ? AND catalog_entry_id = ? AND snapshot_id = ?
       AND source IN ('aep', 'live')`,
    workspaceId,
    catalogEntryId,
    schemaSnapshotId
  );
  return row ? { schemaSnapshotId: row.snapshot_id, tools: readStoredMcpToolsV1(row) } : null;
}

interface McpSnapshotAdmissionRow {
  schemaVersion: unknown;
  snapshot_id: string;
  content_digest: string;
  tools_json: string;
  captured_at: string;
  server_version: string | null;
  approved_schema_digest: string | null;
  approvedSchemaVersion: unknown;
  approved_tools_json: string | null;
  approved_content_digest: string | null;
}

function readCurrentMcpSnapshotRowInTx(
  tx: StorageReadTx,
  workspaceId: string,
  catalogEntryId: string,
  pinnedSchemaSnapshotId: string | null
): McpSnapshotAdmissionRow | undefined {
  return tx.get<McpSnapshotAdmissionRow>(
    `SELECT current.schema_version AS schemaVersion, current.snapshot_id,
       current.content_digest, current.tools_json, current.captured_at, current.server_version,
       current.approved_schema_digest, approved.schema_version AS approvedSchemaVersion,
       approved.tools_json AS approved_tools_json, approved.content_digest AS approved_content_digest
     FROM mcp_tool_schema_snapshots AS current
     LEFT JOIN mcp_tool_schema_snapshots AS approved
       ON approved.workspace_id = current.workspace_id
       AND approved.catalog_entry_id = current.catalog_entry_id
       AND approved.source = 'live'
       AND approved.content_digest = current.approved_schema_digest
     WHERE current.workspace_id = ?
       AND current.catalog_entry_id = ?
       AND current.source = 'live'
       AND (? IS NULL OR current.snapshot_id = ?)
     ORDER BY current.captured_at DESC, current.snapshot_id DESC
     LIMIT 1`,
    workspaceId,
    catalogEntryId,
    pinnedSchemaSnapshotId,
    pinnedSchemaSnapshotId
  );
}

/** Reads the definitions that a server gave last, and those that an administrator accepted last. */
export function readMcpToolDefinitionAdmissionInTx(
  tx: StorageReadTx,
  workspaceId: string,
  catalogEntryId: string
): McpToolDefinitionAdmission | null {
  const row = readCurrentMcpSnapshotRowInTx(tx, workspaceId, catalogEntryId, null);
  if (!row) return null;
  const approvedTools =
    row.approved_tools_json !== null && row.approved_content_digest !== null
      ? readStoredMcpToolsV1({
          schemaVersion: row.approvedSchemaVersion,
          tools_json: row.approved_tools_json,
          content_digest: row.approved_content_digest,
        })
      : null;
  return {
    schemaSnapshotId: row.snapshot_id,
    contentDigest: row.content_digest,
    tools: readStoredMcpToolsV1(row),
    capturedAt: row.captured_at,
    serverVersion: row.server_version,
    approvedSchemaDigest: row.approved_schema_digest,
    approvedTools,
  };
}

function writeMcpSnapshotAdmissionInTx(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly catalogEntryId: string;
    readonly schemaSnapshotId: string;
    readonly capturedAt: string;
    readonly serverVersion: string | null;
    readonly approvedSchemaDigest: string | null;
  }
): void {
  tx.run(
    `UPDATE mcp_tool_schema_snapshots
     SET captured_at = ?, server_version = ?, source = 'live', source_ref = NULL,
       approved_schema_digest = ?
     WHERE workspace_id = ? AND catalog_entry_id = ? AND snapshot_id = ?`,
    input.capturedAt,
    input.serverVersion,
    input.approvedSchemaDigest,
    input.workspaceId,
    input.catalogEntryId,
    input.schemaSnapshotId
  );
}

/** Records one live MCP tool schema snapshot inside a Workspace write transaction. */
export function recordMcpToolSchemaSnapshotInTx(
  tx: StorageWriteTx,
  input: z.infer<typeof McpSchemaRecordInputSchema>
): string {
  const server = input.environmentPackage.supply.mcpServers.find(
    (candidate) => candidate.id === input.serverId
  );
  if (!server) {
    refuse('mcp_schema_snapshot_not_found', 'mcp-server-unavailable');
  }
  const tools = canonicalMcpToolSchemas(input.tools);
  const toolsJson = canonicalJsonText(tools);
  const contentDigest = sha256Hex(toolsJson);

  const previous = tx.get<{
    schemaVersion: unknown;
    captured_at: string;
    snapshot_id: string;
    content_digest: string;
    server_version: string | null;
    tools_json: string;
    source_ref: string | null;
    source: 'live' | 'aep';
    approved_schema_digest: string | null;
  }>(
    `SELECT schema_version AS schemaVersion, captured_at, snapshot_id, content_digest,
            server_version, tools_json, source_ref, source, approved_schema_digest
     FROM mcp_tool_schema_snapshots
     WHERE workspace_id = ? AND catalog_entry_id = ? AND source IN ('live', 'aep')
     ORDER BY CASE WHEN source = 'live' THEN 0 ELSE 1 END, captured_at DESC, snapshot_id DESC
     LIMIT 1`,
    input.workspaceId,
    server.id
  );
  const previousTools = previous ? readStoredMcpToolsV1(previous) : null;
  const pinned =
    server.schemaPolicy === 'pinned' && server.pinnedSchemaSnapshotId
      ? readRetainedMcpSchemaInTx(tx, input.workspaceId, server.id, server.pinnedSchemaSnapshotId)
      : null;
  const snapshotId =
    pinned && isDeepStrictEqual(canonicalMcpToolSchemas(pinned.tools), tools)
      ? pinned.schemaSnapshotId
      : input.schemaSnapshotId;

  const proposalCollision = tx.get<{ snapshot_id: string }>(
    'SELECT snapshot_id FROM mcp_tool_schema_snapshots WHERE snapshot_id = ?',
    input.schemaSnapshotId
  );
  if (proposalCollision) {
    const retained = readRetainedMcpSchemaInTx(
      tx,
      input.workspaceId,
      server.id,
      input.schemaSnapshotId
    );
    if (!retained || !isDeepStrictEqual(canonicalMcpToolSchemas(retained.tools), tools)) {
      refuse('mcp_schema_snapshot_conflict', 'snapshot-identity-conflict');
    }
  }

  if (
    previous &&
    previous.source === 'live' &&
    (server.schemaPolicy !== 'pinned' || snapshotId === previous.snapshot_id) &&
    previous.server_version === (input.serverVersion ?? null) &&
    previous.source_ref === null &&
    isDeepStrictEqual(canonicalMcpToolSchemas(previousTools!), tools)
  ) {
    if (input.capabilityCallId) {
      stampCapabilityCallSchemaSnapshotInTx(tx, input.capabilityCallId, previous.snapshot_id);
    }
    return previous.snapshot_id;
  }

  const previousAt = previous ? Date.parse(previous.captured_at) : Number.NaN;
  const capturedAt = new Date(
    Number.isFinite(previousAt) ? Math.max(Date.now(), previousAt + 1) : Date.now()
  );
  const existing = readLiveMcpSchemaByDigestInTx(tx, input.workspaceId, server.id, contentDigest);
  const inserted = tx.run(
    `INSERT OR IGNORE INTO mcp_tool_schema_snapshots (
       schema_version,
       snapshot_id,
       workspace_id,
       catalog_entry_id,
       source_ref,
       server_version,
       content_digest,
       tools_json,
       source,
       captured_at,
       approved_schema_digest
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    writeRetainedV1({}).schemaVersion,
    snapshotId,
    input.workspaceId,
    server.id,
    null,
    input.serverVersion ?? null,
    contentDigest,
    toolsJson,
    input.source,
    capturedAt.toISOString(),
    previous ? previous.approved_schema_digest : contentDigest
  );

  const collision =
    inserted.changes === 0
      ? tx.get<{
          schemaVersion: unknown;
          catalog_entry_id: string;
          content_digest: string;
          snapshot_id: string;
          source: 'aep' | 'live';
          tools_json: string;
          workspace_id: string;
        }>(
          `SELECT schema_version AS schemaVersion, snapshot_id, workspace_id, catalog_entry_id,
                  content_digest, tools_json, source
           FROM mcp_tool_schema_snapshots
           WHERE snapshot_id = ?`,
          snapshotId
        )
      : undefined;

  let collisionToolsMatch = false;
  if (collision) {
    readRetainedV1(collision, () => undefined);
    try {
      collisionToolsMatch = isDeepStrictEqual(
        canonicalMcpToolSchemas(readStoredMcpToolsV1(collision)),
        canonicalMcpToolSchemas(input.tools)
      );
    } catch {
      collisionToolsMatch = false;
    }
  }
  if (
    collision &&
    (collision.workspace_id !== input.workspaceId ||
      collision.catalog_entry_id !== server.id ||
      !collisionToolsMatch)
  ) {
    refuse('mcp_schema_snapshot_conflict', 'snapshot-collision');
  }

  const schemaSnapshotId =
    server.schemaPolicy === 'pinned' && snapshotId === server.pinnedSchemaSnapshotId
      ? snapshotId
      : (existing?.schemaSnapshotId ?? collision?.snapshot_id ?? snapshotId);

  if (existing || collision) {
    writeMcpSnapshotAdmissionInTx(tx, {
      workspaceId: input.workspaceId,
      catalogEntryId: server.id,
      schemaSnapshotId,
      capturedAt: capturedAt.toISOString(),
      serverVersion: input.serverVersion ?? null,
      approvedSchemaDigest: previous ? previous.approved_schema_digest : null,
    });
  }

  if (inserted.changes === 1 || collision?.source === 'aep') {
    const auditEvent = prepareAuditEvent({
      action: 'mcp.schema.capture',
      actor: (input.environmentPackage.scope.triggerActor as ActorRef) ?? null,
      agentId: input.environmentPackage.agent.agentId,
      launchId: input.environmentPackage.scope.launchId,
      capabilityCallId: input.capabilityCallId ?? null,
      category: 'capability',
      now: capturedAt,
      occurredAt: capturedAt,
      outcome: 'succeeded',
      resource: `mcp-schema:${schemaSnapshotId}`,
      summary: `Captured MCP tool schema for ${server.id}.`,
      workspaceId: input.workspaceId,
    });
    appendAuditEvent(tx, auditEvent);
  }

  if (server.schemaPolicy === 'tracking') {
    const retainedCalls = tx.all<{ schema_version: number }>(
      'SELECT schema_version FROM capability_calls WHERE schema_snapshot_id IS NOT NULL'
    );
    for (const call of retainedCalls) {
      readRetainedV1({ schemaVersion: call.schema_version }, () => undefined);
    }
    tx.run(
      `DELETE FROM mcp_tool_schema_snapshots
       WHERE snapshot_id IN (
         SELECT snapshot_id
         FROM mcp_tool_schema_snapshots
         WHERE workspace_id = ?
           AND catalog_entry_id = ?
           AND source = 'live'
           AND snapshot_id NOT IN (
             SELECT schema_snapshot_id
             FROM capability_calls
             WHERE schema_snapshot_id IS NOT NULL
           )
         ORDER BY CASE WHEN content_digest = (
           SELECT admitted.approved_schema_digest
           FROM mcp_tool_schema_snapshots AS admitted
           WHERE admitted.workspace_id = ? AND admitted.catalog_entry_id = ?
             AND admitted.source = 'live'
           ORDER BY admitted.captured_at DESC, admitted.snapshot_id DESC LIMIT 1
         ) THEN 0 ELSE 1 END, captured_at DESC, snapshot_id DESC
         LIMIT -1 OFFSET ?
       )`,
      input.workspaceId,
      server.id,
      input.workspaceId,
      server.id,
      TRACKING_SNAPSHOT_RETENTION
    );
  }

  if (input.capabilityCallId) {
    stampCapabilityCallSchemaSnapshotInTx(tx, input.capabilityCallId, schemaSnapshotId);
  }
  return schemaSnapshotId;
}

/** Approves the current observed MCP definition candidate inside a Workspace write transaction. */
export function approveMcpDefinitionInTx(
  tx: StorageWriteTx,
  input: z.infer<typeof McpSchemaApproveInputSchema>
): string {
  const admission = readMcpToolDefinitionAdmissionInTx(tx, input.workspaceId, input.catalogEntryId);
  if (
    !admission ||
    admission.schemaSnapshotId !== input.schemaSnapshotId ||
    admission.contentDigest !== input.schemaDigest ||
    admission.approvedSchemaDigest !== input.replacedDigest ||
    admission.approvedSchemaDigest === admission.contentDigest
  ) {
    refuse('approval_preview_unavailable', 'mcp-definition-candidate');
  }
  writeMcpSnapshotAdmissionInTx(tx, {
    workspaceId: input.workspaceId,
    catalogEntryId: input.catalogEntryId,
    schemaSnapshotId: admission.schemaSnapshotId,
    capturedAt: admission.capturedAt,
    serverVersion: admission.serverVersion,
    approvedSchemaDigest: admission.contentDigest,
  });
  return admission.schemaSnapshotId;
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

function threadVisibilityPredicate(
  tx: StorageReadTx,
  workspaceId: string,
  caller: StorageCaller
): (threadId: string | null) => boolean {
  const cache = new Map<string, boolean>();
  return (threadId) => {
    if (!threadId) return true;
    let allowed = cache.get(threadId);
    if (allowed === undefined) {
      const row = readThreadRow(tx, { kind: 'workspace', workspaceId }, threadId);
      allowed = row !== null && mayReadThreadRecord(row.thread, caller);
      cache.set(threadId, allowed);
    }
    return allowed;
  };
}

const USAGE_PAGE_STEP = 200;

function readNoContactCallIdsInTx(tx: StorageReadTx, workspaceId: string): Set<string> {
  const noContact = new Set<string>();
  const decisionRows = tx.all<{ context_summary_json: string | null }>(
    `SELECT context_summary_json FROM permission_decisions
     WHERE workspace_id = ? AND result = 'deny' AND reason_code = 'mcp_approval_submission_refused'`,
    workspaceId
  );
  for (const row of decisionRows) {
    if (!row.context_summary_json) continue;
    try {
      const parsed = JSON.parse(row.context_summary_json) as Record<string, unknown>;
      if (parsed.upstreamContacted === false && typeof parsed.capabilityCallId === 'string') {
        noContact.add(parsed.capabilityCallId);
      }
    } catch {
      // Unreadable summary adds no no-contact annotation.
    }
  }
  return noContact;
}

function readUsagePageInTx(
  tx: StorageReadTx,
  payload: z.infer<typeof UsagePageInputSchema> & { readonly caller: StorageCaller }
): UsageEvidencePage {
  const { workspaceId, caller, filter } = payload;
  const limit = payload.limit ?? Number.POSITIVE_INFINITY;
  const mayRead = threadVisibilityPredicate(tx, workspaceId, caller);

  const capabilityCalls: CapabilityCallLedgerRecord[] = [];
  let moreCalls = false;
  if (payload.callsAfter !== null) {
    const selectors = Object.entries({
      workspace_id: workspaceId,
      turn_id: filter.turnId,
      item_id: filter.itemId,
      call_id: filter.capabilityCallId,
    }).filter(([, value]) => value != null);
    let after = payload.callsAfter;
    for (;;) {
      const conditions = [
        ...selectors.map(([column]) => `${column} = ?`),
        ...(after ? ["(COALESCE(started_at, ''), call_id) > (?, ?)"] : []),
      ];
      const rows = tx.all<CapabilityCallRow>(
        `SELECT * FROM capability_calls
         WHERE ${conditions.join(' AND ')}
         ORDER BY COALESCE(started_at, '') ASC, call_id ASC LIMIT ${USAGE_PAGE_STEP}`,
        ...selectors.map(([, value]) => value),
        ...(after ? [after.startedAt, after.id] : [])
      );
      let reachedLimit = false;
      for (const row of rows) {
        const call = capabilityCallFromRow(row);
        if (!mayRead(call.threadId)) continue;
        if (capabilityCalls.length === limit) {
          moreCalls = true;
          reachedLimit = true;
          break;
        }
        capabilityCalls.push(call);
      }
      if (reachedLimit) break;
      const last = rows.at(-1);
      if (!last || rows.length < USAGE_PAGE_STEP) break;
      after = { startedAt: last.started_at ?? '', id: last.call_id };
    }
    if (capabilityCalls.length > 0) {
      const noContact = readNoContactCallIdsInTx(tx, workspaceId);
      if (noContact.size > 0) {
        for (let i = 0; i < capabilityCalls.length; i++) {
          const call = capabilityCalls[i]!;
          if (noContact.has(call.id)) {
            capabilityCalls[i] = { ...call, upstreamContacted: false as const };
          }
        }
      }
    }
  }

  const usageRecords: UsageRecord[] = [];
  let moreUsage = false;
  if (payload.usageAfter !== null) {
    const selectors = Object.entries({
      'u.workspace_id': workspaceId,
      'u.turn_id': filter.turnId,
      'u.item_id': filter.itemId,
      'u.capability_call_id': filter.capabilityCallId,
    }).filter(([, value]) => value != null);
    let after = payload.usageAfter;
    for (;;) {
      const conditions = [
        ...selectors.map(([column]) => `${column} = ?`),
        ...(after ? ['(u.recorded_at, u.usage_id) > (?, ?)'] : []),
      ];
      const rows = tx.all<
        Record<string, unknown> & {
          readonly recorded_at: string;
          readonly usage_id: string;
          readonly call_thread_id: string | null;
        }
      >(
        `SELECT u.*, c.thread_id AS call_thread_id
         FROM usage_records u
         LEFT JOIN capability_calls c ON c.call_id = u.capability_call_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY u.recorded_at ASC, u.usage_id ASC LIMIT ${USAGE_PAGE_STEP}`,
        ...selectors.map(([, value]) => value),
        ...(after ? [after.recordedAt, after.id] : [])
      );
      let reachedLimit = false;
      for (const row of rows) {
        const usage = usageRecordFromRow(row);
        if (!mayRead(usage.threadId) || !mayRead(row.call_thread_id ?? null)) continue;
        if (usageRecords.length === limit) {
          moreUsage = true;
          reachedLimit = true;
          break;
        }
        usageRecords.push(usage);
      }
      if (reachedLimit) break;
      const last = rows.at(-1);
      if (!last || rows.length < USAGE_PAGE_STEP) break;
      after = { recordedAt: last.recorded_at, id: last.usage_id };
    }
  }

  return { capabilityCalls, moreCalls, usageRecords, moreUsage };
}

/** Sealed Gateway storage operations registered in the storage worker (`storage-operations/gateway.ts`). */
export const gatewayStorageOperations = defineOwnerStorageOperations('Gateway', {
  capabilityCallStart: {
    kind: 'write',
    op: 'gateway.capability-call.start',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof CallStartInputSchema> =>
      CallStartInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof CallStartInputSchema>) => scopeDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof CallStartInputSchema>) => {
      assertScopeMatch(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) =>
      value as StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>,
    answer: {
      requested: (ctx: StorageReadContext, payload: z.infer<typeof CallStartInputSchema>) => {
        if (payload.context.requestId) {
          const existing = ctx.tx.get<{ call_id: string }>(
            `SELECT call_id FROM capability_calls
             WHERE workspace_id IS ? AND request_id = ? AND family = ? AND operation = ?
             ORDER BY started_at LIMIT 1`,
            payload.workspaceId ?? null,
            payload.context.requestId,
            payload.context.family,
            payload.context.operation
          );
          if (existing) return existing.call_id;
        }
        return payload.callId ?? null;
      },
      key: (result: StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>) =>
        result.id,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof CallStartInputSchema>) =>
      startCapabilityCallInTx(ctx.tx, payload.scope, payload.workspaceId ?? null, {
        ...(payload.callId !== undefined ? { callId: payload.callId } : {}),
        context: payload.context as GatewayCallContext | ServerGatewayCallContext,
        ...(payload.decision !== undefined ? { decision: payload.decision } : {}),
        ...(payload.admissionProof !== undefined ? { admissionProof: payload.admissionProof } : {}),
        ...(payload.requireAdmissionProof !== undefined
          ? { requireAdmissionProof: payload.requireAdmissionProof }
          : {}),
        ...(payload.auditLineage !== undefined ? { auditLineage: payload.auditLineage } : {}),
        ...(payload.systemPromptDigest !== undefined
          ? { systemPromptDigest: payload.systemPromptDigest }
          : {}),
        ...(payload.initializeRaw !== undefined ? { initializeRaw: payload.initializeRaw } : {}),
        ...(payload.actionApprovalId ? { actionApprovalId: payload.actionApprovalId } : {}),
        ...(payload.actionSummary ? { actionSummary: payload.actionSummary } : {}),
        ...(payload.actionReceipt !== undefined ? { actionReceipt: payload.actionReceipt } : {}),
        ...(payload.now !== undefined ? { now: payload.now } : {}),
      }),
  },

  capabilityCallFinish: {
    kind: 'write',
    op: 'gateway.capability-call.finish',
    families: ['core', 'workspace'],
    whileArchiving: true,
    lifecycleObjects: ['Turn', 'Item'],
    effects: (ctx: StorageReadContext, payload: z.infer<typeof CallFinishInputSchema>) =>
      serverCallEffects(ctx.tx, [payload]),
    validateInput: (payload: unknown): z.infer<typeof CallFinishInputSchema> => {
      const parsed = CallFinishInputSchema.parse(payload);
      if (parsed.usage && parsed.usage.call.id !== parsed.callId) {
        refuse('capability_call_conflict', 'finish-usage-call-mismatch', 'validate');
      }
      return parsed;
    },
    bindSubject: (payload: z.infer<typeof CallFinishInputSchema>) => scopeDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof CallFinishInputSchema>) => {
      assertScopeMatch(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as { readonly callId: string },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof CallFinishInputSchema>) =>
        payload.callId,
      key: (result: { readonly callId: string }) => result.callId,
      project: (tx: StorageReadTx, { callId }: z.infer<typeof CallFinishInputSchema>) =>
        findCapabilityCallByIdInTx(tx, callId)?.completed_at
          ? { callId }
          : refuse('capability_call_conflict', 'finish-not-stored'),
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof CallFinishInputSchema>): void => {
      const workspaceId = payload.workspaceId ?? null;
      const targetCall = findCapabilityCallByIdInTx(ctx.tx, payload.callId);
      if (
        !targetCall ||
        (payload.scope === 'workspace'
          ? !workspaceId || targetCall.workspace_id !== workspaceId
          : targetCall.workspace_id !== null)
      ) {
        refuse('capability_call_not_found', 'finish-call-missing');
      }
      if (isBoundAdministrationCallRow(targetCall)) {
        refuse('capability_call_conflict', 'bound-call-generic-finish-forbidden');
      }
      if (targetCall.completed_at !== null) {
        // Only a fresh Action finish may authorize disclosure of its local reply.
        // Equal receipts do not identify the winner, especially for omitted results.
        if (
          targetCall.family === 'mcp' &&
          targetCall.operation === 'action.call' &&
          payload.status === 'succeeded' &&
          payload.actionReceipt !== undefined
        )
          refuse(
            'recovery_required',
            payload.actionReceipt.targetKey.origin === 'connector'
              ? 'connector-write-already-finished'
              : 'mcp-write-already-finished'
          );
        return;
      }
      if (payload.schemaSnapshotId !== undefined)
        stampCapabilityCallSchemaSnapshotInTx(ctx.tx, payload.callId, payload.schemaSnapshotId);
      if (payload.usage)
        recordUsageInTx(ctx.tx, payload.scope, workspaceId, {
          call: payload.usage.call as StartedCapabilityCall<
            GatewayCallContext | ServerGatewayCallContext
          >,
          records: payload.usage.records,
          ...(payload.usage.now !== undefined ? { now: payload.usage.now } : {}),
        });
      // One time for both, so that the duration and the end of the call agree.
      const now = payload.now ?? new Date().toISOString();
      showServerCallInTx(ctx, { ...payload, now });
      finishCapabilityCallInTx(ctx.tx, payload.scope, workspaceId, {
        callId: payload.callId,
        status: payload.status,
        errorCode: payload.errorCode,
        upstreamHttpStatus: payload.upstreamHttpStatus,
        refusedResultBytes: payload.refusedResultBytes,
        deliveredKnowledgeAnswer: payload.deliveredKnowledgeAnswer,
        ...(payload.actionReceipt !== undefined ? { actionReceipt: payload.actionReceipt } : {}),
        auditLineage: payload.auditLineage,
        clearItem: payload.clearItem,
        now,
      });
    },
  },

  actionReceiptFind: {
    kind: 'read',
    op: 'gateway.action-receipt.find',
    families: ['workspace'],
    validateInput: (payload: unknown) =>
      z
        .strictObject({
          workspaceId: z.string().min(1),
          requestId: RequestIdSchema,
        })
        .parse(payload),
    bindSubject: (payload: { readonly workspaceId: string }) => `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) =>
      value as {
        readonly callId: string;
        readonly status: string;
        readonly errorCode: string | null;
        readonly receipt: ActionReceiptExtension;
      } | null,
    handler: (
      ctx: StorageReadContext,
      payload: { readonly workspaceId: string; readonly requestId: string }
    ) => {
      const row = ctx.tx.get<CapabilityCallRow>(
        `SELECT * FROM capability_calls
         WHERE workspace_id = ? AND request_id = ? AND family = 'mcp' AND operation = 'action.call'
         ORDER BY started_at LIMIT 1`,
        payload.workspaceId,
        payload.requestId
      );
      if (!row) return null;
      readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
      let receipt: ActionReceiptExtension;
      try {
        receipt = storedActionReceipt(row).receipt;
      } catch (cause) {
        refuse('recovery_required', 'damaged-action-receipt', 'execute', cause);
      }
      return {
        callId: row.call_id,
        status: row.status,
        errorCode: row.error_code,
        receipt,
      };
    },
  },

  capabilityCallStampSchema: {
    kind: 'write',
    op: 'gateway.capability-call.stamp-schema',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof CallStampSchemaInputSchema> =>
      CallStampSchemaInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof CallStampSchemaInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as { readonly callId: string },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof CallStampSchemaInputSchema>) =>
        payload.callId,
      key: (result: { readonly callId: string }) => result.callId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof CallStampSchemaInputSchema>) => {
      stampCapabilityCallSchemaSnapshotInTx(ctx.tx, payload.callId, payload.schemaSnapshotId);
      return { callId: payload.callId };
    },
  },

  capabilityCallStampSystemPrompt: {
    kind: 'write',
    op: 'gateway.capability-call.stamp-system-prompt',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof CallStampSystemPromptInputSchema> =>
      CallStampSystemPromptInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof CallStampSystemPromptInputSchema>) => scopeDbKey(payload),
    authorize: (
      ctx: StorageReadContext,
      payload: z.infer<typeof CallStampSystemPromptInputSchema>
    ) => {
      assertScopeMatch(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as { readonly callId: string },
    answer: {
      requested: (
        _ctx: StorageReadContext,
        payload: z.infer<typeof CallStampSystemPromptInputSchema>
      ) => payload.callId,
      key: (result: { readonly callId: string }) => result.callId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof CallStampSystemPromptInputSchema>
    ) => {
      persistLlmCapabilityCallSystemPromptDigestInTx(
        ctx.tx,
        payload.callId,
        payload.systemPromptDigest
      );
      return { callId: payload.callId };
    },
  },

  capabilityCallWriteRouteLineage: {
    kind: 'write',
    op: 'gateway.capability-call.write-route-lineage',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof CallWriteRouteLineageInputSchema> =>
      CallWriteRouteLineageInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof CallWriteRouteLineageInputSchema>) => scopeDbKey(payload),
    authorize: (
      ctx: StorageReadContext,
      payload: z.infer<typeof CallWriteRouteLineageInputSchema>
    ) => {
      assertScopeMatch(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) =>
      value as { readonly callId: string; readonly entryIndex: number },
    answer: {
      requested: (
        _ctx: StorageReadContext,
        payload: z.infer<typeof CallWriteRouteLineageInputSchema>
      ) => payload.callId,
      key: (result: { readonly callId: string }) => result.callId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof CallWriteRouteLineageInputSchema>
    ) => {
      const entryIndex = writeGatewayRouteLineageInTx(ctx.tx, payload);
      return { callId: payload.callId, entryIndex };
    },
  },

  capabilityCallRecoverRunning: {
    kind: 'write',
    op: 'gateway.capability-call.recover-running',
    families: ['core', 'workspace'],
    whileArchiving: true,
    lifecycleObjects: ['Turn', 'Item'],
    effects: (ctx: StorageReadContext, payload: z.infer<typeof CallRecoverRunningInputSchema>) => {
      const running = readRunningCallsInTx(ctx.tx, payload.scope, payload.workspaceId ?? null);
      const boundEffects: LifecycleEffect[] = [];
      const otherEnds: ShownEnd[] = [];
      for (const call of running) {
        if (
          payload.scope === 'workspace' &&
          payload.workspaceId &&
          isBoundAdministrationCallRow(call)
        ) {
          const openItem = boundAdministrationCallRecoveryItem(ctx, payload.workspaceId, call);
          if (openItem) {
            boundEffects.push({
              object: 'Item',
              subjectKey: { id: openItem.id },
              endsIn: ['Incomplete'],
            });
          }
          continue;
        }
        otherEnds.push({ ...LEFT_BEHIND, callId: call.call_id });
      }
      return [...boundEffects, ...serverCallEffects(ctx.tx, otherEnds)];
    },
    validateInput: (payload: unknown): z.infer<typeof CallRecoverRunningInputSchema> =>
      CallRecoverRunningInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof CallRecoverRunningInputSchema>) => scopeDbKey(payload),
    authorize: (
      ctx: StorageReadContext,
      payload: z.infer<typeof CallRecoverRunningInputSchema>
    ) => {
      assertScopeMatch(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as { readonly recoveredCount: number },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof CallRecoverRunningInputSchema>
    ) => ({
      recoveredCount: recoverRunningCapabilityCallsInTx(
        ctx,
        payload.scope,
        payload.workspaceId ?? null,
        payload.now
      ),
    }),
  },

  usageRecord: {
    kind: 'write',
    op: 'gateway.usage.record',
    families: ['core', 'workspace'],
    whileArchiving: true,
    validateInput: (payload: unknown): z.infer<typeof UsageRecordInputSchema> =>
      UsageRecordInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UsageRecordInputSchema>) => scopeDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof UsageRecordInputSchema>) => {
      assertScopeMatch(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) =>
      value as { readonly callId: string; readonly usageIds: string[] },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof UsageRecordInputSchema>) =>
        payload.call.id,
      key: (result: { readonly callId: string }) => result.callId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof UsageRecordInputSchema>) => {
      const usageIds = recordUsageInTx(ctx.tx, payload.scope, payload.workspaceId ?? null, {
        call: payload.call as StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>,
        records: payload.records,
        ...(payload.now !== undefined ? { now: payload.now } : {}),
      });
      return { callId: payload.call.id, usageIds };
    },
  },

  capabilityCallList: {
    kind: 'read',
    op: 'gateway.capability-call.list',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown) => {
      const parsed = CallListInputSchema.parse(payload);
      return { ...parsed, caller: parseStorageCaller(parsed.caller) };
    },
    bindSubject: (payload: {
      readonly scope: 'core' | 'workspace';
      readonly workspaceId?: string | undefined;
    }) => scopeDbKey(payload),
    authorize: (
      ctx: StorageReadContext,
      payload: {
        readonly scope: 'core' | 'workspace';
        readonly workspaceId?: string | undefined;
        readonly caller: StorageCaller;
      }
    ) => {
      assertScopeMatch(ctx, payload);
      return payload.scope === 'workspace'
        ? authorizeWorkspaceCaller(ctx, payload.workspaceId!, payload.caller)
        : authorizeServerCaller(payload.caller);
    },
    validateOutput: (value: unknown) => value as CapabilityCallLedgerRecord[],
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof CallListInputSchema> & { readonly caller: StorageCaller }
    ): CapabilityCallLedgerRecord[] => {
      if (payload.scope === 'core') {
        const rows = ctx.tx.all<CapabilityCallRow>(
          'SELECT * FROM capability_calls ORDER BY started_at, call_id'
        );
        return rows.map((row) => capabilityCallFromRow(row, true));
      }
      const workspaceId = payload.workspaceId!;
      const mayRead = payload.filterVisibleThreads
        ? threadVisibilityPredicate(ctx.tx, workspaceId, payload.caller)
        : () => true;
      if (payload.threadId && payload.turnId && payload.family) {
        const rows = ctx.tx.all<CapabilityCallRow>(
          `SELECT * FROM capability_calls INDEXED BY capability_calls_turn_family_idx
           WHERE workspace_id = ? AND thread_id = ? AND turn_id = ? AND family = ?
           ORDER BY started_at, call_id`,
          workspaceId,
          payload.threadId,
          payload.turnId,
          payload.family
        );
        return rows
          .map((row) => capabilityCallFromRow(row))
          .filter((call) => mayRead(call.threadId));
      }
      const noContact =
        payload.selection !== 'unsettled'
          ? readNoContactCallIdsInTx(ctx.tx, workspaceId)
          : new Set<string>();
      const unsettled = payload.selection === 'unsettled';
      const rows = ctx.tx.all<CapabilityCallRow>(
        `SELECT * FROM capability_calls
         WHERE workspace_id = ? ${unsettled ? `AND (status IN ('running','unknown') OR status NOT IN (${CapabilityCallStatusSchema.options.map(() => '?').join(',')}))` : ''}
         ORDER BY started_at, call_id`,
        workspaceId,
        ...(unsettled ? CapabilityCallStatusSchema.options : [])
      );
      return rows
        .map((row) => {
          const call = capabilityCallFromRow(row);
          return noContact.has(call.id) ? { ...call, upstreamContacted: false as const } : call;
        })
        .filter((call) => mayRead(call.threadId));
    },
  },

  usageList: {
    kind: 'read',
    op: 'gateway.usage.list',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown) => {
      const parsed = UsageListInputSchema.parse(payload);
      return { ...parsed, caller: parseStorageCaller(parsed.caller) };
    },
    bindSubject: (payload: {
      readonly scope: 'core' | 'workspace';
      readonly workspaceId?: string | undefined;
    }) => scopeDbKey(payload),
    authorize: (
      ctx: StorageReadContext,
      payload: {
        readonly scope: 'core' | 'workspace';
        readonly workspaceId?: string | undefined;
        readonly caller: StorageCaller;
      }
    ) => {
      assertScopeMatch(ctx, payload);
      return payload.scope === 'workspace'
        ? authorizeWorkspaceCaller(ctx, payload.workspaceId!, payload.caller)
        : authorizeServerCaller(payload.caller);
    },
    validateOutput: (value: unknown) => value as (UsageRecord | ServerUsageRecord)[],
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof UsageListInputSchema> & { readonly caller: StorageCaller }
    ): (UsageRecord | ServerUsageRecord)[] => {
      if (payload.scope === 'core') {
        const rows = ctx.tx.all('SELECT * FROM usage_records ORDER BY recorded_at, usage_id');
        return rows.map((row) => usageRecordFromRow(row, true));
      }
      const workspaceId = payload.workspaceId!;
      const mayRead = payload.filterVisibleThreads
        ? threadVisibilityPredicate(ctx.tx, workspaceId, payload.caller)
        : () => true;
      const rows = ctx.tx.all<Record<string, unknown> & { readonly call_thread_id: string | null }>(
        `SELECT u.*, c.thread_id AS call_thread_id
         FROM usage_records u
         LEFT JOIN capability_calls c ON c.call_id = u.capability_call_id
         WHERE u.workspace_id = ?
         ORDER BY u.recorded_at, u.usage_id`,
        workspaceId
      );
      return rows
        .filter(
          (row) =>
            mayRead((row.thread_id as string | null) ?? null) && mayRead(row.call_thread_id ?? null)
        )
        .map((row) => usageRecordFromRow(row));
    },
  },

  usagePageRead: {
    kind: 'read',
    op: 'gateway.usage.page',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const parsed = UsagePageInputSchema.parse(payload);
      return { ...parsed, caller: parseStorageCaller(parsed.caller) };
    },
    bindSubject: (payload: { readonly workspaceId: string }) => `workspace:${payload.workspaceId}`,
    authorize: (
      ctx: StorageReadContext,
      payload: { readonly workspaceId: string; readonly caller: StorageCaller }
    ) => authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown) => value as UsageEvidencePage,
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof UsagePageInputSchema> & { readonly caller: StorageCaller }
    ): UsageEvidencePage => readUsagePageInTx(ctx.tx, payload),
  },

  launchUsageLatest: {
    kind: 'read',
    op: 'gateway.launch-usage.latest',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof LaunchUsageLatestInputSchema> =>
      LaunchUsageLatestInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof LaunchUsageLatestInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as CurrentLaunchLlmUsage | null,
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof LaunchUsageLatestInputSchema>
    ): CurrentLaunchLlmUsage | null => {
      const row = ctx.tx.get<{
        readonly usage_schema_version: number;
        readonly call_schema_version: number;
        readonly capability_call_id: string;
        readonly model_id: string;
        readonly recorded_at: string;
        readonly turn_id: string;
      }>(
        `SELECT
           usage.schema_version AS usage_schema_version,
           call.schema_version AS call_schema_version,
           usage.capability_call_id AS capability_call_id,
           usage.model_id AS model_id,
           usage.recorded_at AS recorded_at,
           usage.turn_id AS turn_id
         FROM usage_records usage
         INNER JOIN capability_calls call ON call.call_id = usage.capability_call_id
         WHERE usage.workspace_id = ?
           AND usage.thread_id = ?
           AND usage.launch_id = ?
           AND usage.category = 'llm'
           AND usage.model_id IS NOT NULL
           AND usage.model_id != ''
           AND usage.turn_id IS NOT NULL
           AND call.family = 'llm'
           AND call.workspace_id = usage.workspace_id
           AND call.thread_id = usage.thread_id
           AND call.turn_id = usage.turn_id
           AND call.launch_id = usage.launch_id
         ORDER BY usage.recorded_at DESC, usage.usage_id DESC
         LIMIT 1`,
        payload.workspaceId,
        payload.threadId,
        payload.launchId
      );
      if (!row) return null;
      readRetainedV1({ schemaVersion: row.usage_schema_version }, () => undefined);
      readRetainedV1({ schemaVersion: row.call_schema_version }, () => undefined);
      return {
        capabilityCallId: row.capability_call_id,
        modelId: row.model_id,
        recordedAt: row.recorded_at,
        turnId: row.turn_id,
      };
    },
  },

  mcpSchemaRecord: {
    kind: 'write',
    op: 'gateway.mcp-schema.record',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof McpSchemaRecordInputSchema> =>
      McpSchemaRecordInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof McpSchemaRecordInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as { readonly schemaSnapshotId: string },
    answer: {
      requested: (ctx: StorageReadContext, payload: z.infer<typeof McpSchemaRecordInputSchema>) => {
        const tools = canonicalMcpToolSchemas(payload.tools);
        const contentDigest = sha256Hex(canonicalJsonText(tools));
        const server = payload.environmentPackage.supply.mcpServers.find(
          (entry) => entry.id === payload.serverId
        );
        if (server?.schemaPolicy === 'pinned' && server.pinnedSchemaSnapshotId) {
          const pinned = readRetainedMcpSchemaInTx(
            ctx.tx,
            payload.workspaceId,
            server.id,
            server.pinnedSchemaSnapshotId
          );
          if (pinned && isDeepStrictEqual(canonicalMcpToolSchemas(pinned.tools), tools)) {
            return pinned.schemaSnapshotId;
          }
        }
        const existing = ctx.tx.get<{ snapshot_id: string }>(
          `SELECT snapshot_id FROM mcp_tool_schema_snapshots
           WHERE workspace_id = ? AND catalog_entry_id = ? AND source = ? AND content_digest = ?
           ORDER BY captured_at DESC, snapshot_id DESC LIMIT 1`,
          payload.workspaceId,
          payload.serverId,
          payload.source,
          contentDigest
        );
        return existing?.snapshot_id ?? payload.schemaSnapshotId;
      },
      key: (result: { readonly schemaSnapshotId: string }) => result.schemaSnapshotId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof McpSchemaRecordInputSchema>) => ({
      schemaSnapshotId: recordMcpToolSchemaSnapshotInTx(ctx.tx, payload),
    }),
  },

  mcpSchemaImport: {
    kind: 'write',
    op: 'gateway.mcp-schema.import',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof McpSchemaImportInputSchema> =>
      McpSchemaImportInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof McpSchemaImportInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as { readonly importedCount: number },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof McpSchemaImportInputSchema>) => {
      for (const snapshot of payload.snapshots) {
        if (snapshot.workspaceId !== payload.workspaceId) {
          refuse('invalid_request', 'mcp-import-workspace-mismatch', 'validate');
        }
        const existing = ctx.tx.get<{
          schemaVersion: unknown;
          workspace_id: string;
          catalog_entry_id: string;
          content_digest: string;
          tools_json: string;
        }>(
          `SELECT schema_version AS schemaVersion, workspace_id, catalog_entry_id, content_digest, tools_json
           FROM mcp_tool_schema_snapshots WHERE snapshot_id = ?`,
          snapshot.schemaSnapshotId
        );
        const tools = z.array(StoredMcpToolV1Schema).parse(snapshot.tools);
        if (
          existing &&
          (existing.workspace_id !== snapshot.workspaceId ||
            existing.catalog_entry_id !== snapshot.catalogEntryId ||
            !isDeepStrictEqual(readStoredMcpToolsV1(existing), tools))
        ) {
          refuse('mcp_schema_snapshot_conflict', 'import-identity-conflict');
        }
        const toolsJson =
          snapshot.toolsJson ??
          (tools.some((tool) => tool.description !== undefined)
            ? canonicalJsonText(canonicalMcpToolSchemas(tools))
            : JSON.stringify(
                snapshot.tools.map(({ inputSchema, name }) => ({ inputSchema, name }))
              ));
        if (
          sha256Hex(toolsJson) !== snapshot.contentDigest ||
          !isDeepStrictEqual(z.array(StoredMcpToolV1Schema).parse(JSON.parse(toolsJson)), tools)
        ) {
          refuse('mcp_schema_snapshot_conflict', 'import-digest-mismatch');
        }
        ctx.tx.run(
          `INSERT OR IGNORE INTO mcp_tool_schema_snapshots (
             schema_version, snapshot_id, workspace_id, catalog_entry_id, source_ref,
             server_version, content_digest, tools_json, source, captured_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'aep', ?)`,
          writeRetainedV1({}).schemaVersion,
          snapshot.schemaSnapshotId,
          snapshot.workspaceId,
          snapshot.catalogEntryId,
          snapshot.sourceRef,
          snapshot.serverVersion,
          snapshot.contentDigest,
          toolsJson,
          snapshot.capturedAt
        );
      }
      return { importedCount: payload.snapshots.length };
    },
  },

  mcpSchemaRead: {
    kind: 'read',
    op: 'gateway.mcp-schema.read',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof McpSchemaReadInputSchema> =>
      McpSchemaReadInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof McpSchemaReadInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof McpSchemaReadInputSchema>) => {
      switch (payload.kind) {
        case 'retained':
          return readRetainedMcpSchemaInTx(
            ctx.tx,
            payload.workspaceId,
            payload.catalogEntryId,
            payload.schemaSnapshotId
          );
        case 'current': {
          const row = readCurrentMcpSnapshotRowInTx(
            ctx.tx,
            payload.workspaceId,
            payload.catalogEntryId,
            payload.pinnedSchemaSnapshotId
          );
          return row
            ? { schemaSnapshotId: row.snapshot_id, tools: readStoredMcpToolsV1(row) }
            : null;
        }
        case 'admission':
          return readMcpToolDefinitionAdmissionInTx(
            ctx.tx,
            payload.workspaceId,
            payload.catalogEntryId
          );
        case 'turn': {
          const bound = ctx.tx.get<{ schemaVersion: unknown; schema_snapshot_id: string }>(
            `SELECT schema_version AS schemaVersion, schema_snapshot_id FROM capability_calls
             WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
               AND launch_id = ? AND package_snapshot_id = ?
               AND family = 'mcp' AND ? IN (service_ref, provider_ref)
               AND operation IN ('tools/list', 'tools/call', 'mcp.list-tools', 'mcp.call-tool')
               AND schema_snapshot_id IS NOT NULL
             ORDER BY started_at, call_id LIMIT 1`,
            payload.workspaceId,
            payload.threadId,
            payload.turnId,
            payload.launchId,
            payload.packageSnapshotId,
            payload.catalogEntryId
          );
          if (!bound) return null;
          readRetainedV1(bound, () => bound);
          const row = readCurrentMcpSnapshotRowInTx(
            ctx.tx,
            payload.workspaceId,
            payload.catalogEntryId,
            bound.schema_snapshot_id
          );
          if (
            !row ||
            (payload.schemaPolicy === 'pinned' &&
              row.snapshot_id !== payload.pinnedSchemaSnapshotId)
          ) {
            refuse('mcp_schema_snapshot_conflict', 'mcp-schema-drift');
          }
          return { schemaSnapshotId: row.snapshot_id, tools: readStoredMcpToolsV1(row) };
        }
        case 'exportable': {
          const rows = ctx.tx.all<{
            schemaVersion: unknown;
            captured_at: string;
            catalog_entry_id: string;
            content_digest: string;
            snapshot_id: string;
            server_version: string | null;
            source: 'aep' | 'live';
            source_ref: string | null;
            tools_json: string;
            workspace_id: string;
          }>(
            `SELECT schema_version AS schemaVersion, snapshot_id, workspace_id, catalog_entry_id,
                    source_ref, server_version, content_digest, tools_json, source, captured_at
             FROM mcp_tool_schema_snapshots
             WHERE workspace_id = ?
             ORDER BY captured_at ASC, snapshot_id ASC`,
            payload.workspaceId
          );
          return rows.map(
            (row): ExportableMcpToolSchemaSnapshot => ({
              capturedAt: row.captured_at,
              catalogEntryId: row.catalog_entry_id,
              contentDigest: row.content_digest,
              schemaSnapshotId: row.snapshot_id,
              serverVersion: row.server_version,
              source: row.source,
              sourceRef: row.source_ref,
              tools: readStoredMcpToolsV1(row),
              toolsJson: row.tools_json,
              workspaceId: row.workspace_id,
            })
          );
        }
      }
    },
  },

  subscriptionAuditCheck: {
    kind: 'read',
    op: 'gateway.subscription-audit.check',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof SubscriptionAuditCheckInputSchema> =>
      SubscriptionAuditCheckInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as CodexResetAuditCheckResult,
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof SubscriptionAuditCheckInputSchema>
    ): CodexResetAuditCheckResult => {
      const prior =
        ctx.tx.get<CodexResetAuditRow>(
          `SELECT rowid AS sequence, request_id AS requestId, resource, action, outcome, error_code AS errorCode
           FROM audit_events
           WHERE request_id = ? AND action IN (${CODEX_RESET_ACTIONS.map(() => '?').join(',')})
           ORDER BY rowid DESC LIMIT 1`,
          payload.redeemRequestId,
          ...CODEX_RESET_ACTIONS
        ) ?? null;
      const replaced = prior
        ? ctx.tx.get(
            `SELECT 1 FROM audit_events WHERE rowid > ? AND resource = ?
             AND action IN ('provider_subscription.credential.store', 'provider_subscription.credential.rotate',
               'provider_subscription.credential.revoke', 'provider_subscription.account.delete', 'provider_subscription.account.create')
             LIMIT 1`,
            prior.sequence,
            payload.accountResource
          ) !== undefined
        : false;
      const pending = ctx.tx.get<{ requestId: string }>(
        `SELECT a.request_id AS requestId FROM audit_events a
         WHERE a.action IN (${CODEX_RESET_ACTIONS.map(() => '?').join(',')})
           AND substr(a.resource, 1, ?) = ? AND a.outcome = 'unknown'
           AND NOT EXISTS (
             SELECT 1 FROM audit_events b
             WHERE b.request_id = a.request_id AND b.action = a.action AND b.rowid > a.rowid
           )
         LIMIT 1`,
        ...CODEX_RESET_ACTIONS,
        payload.resetResourcePrefix.length,
        payload.resetResourcePrefix
      );
      const previousWindowExists = payload.weeklyWindowSuffix
        ? ctx.tx.get(
            `SELECT 1 FROM audit_events
             WHERE action = 'provider_subscription.reset.weekly'
               AND substr(resource, 1, ?) = ?
               AND substr(resource, -?) = ?
             LIMIT 1`,
            payload.resetResourcePrefix.length,
            payload.resetResourcePrefix,
            payload.weeklyWindowSuffix.length,
            payload.weeklyWindowSuffix
          ) !== undefined
        : false;
      return {
        prior,
        replaced,
        pendingRequestId: pending?.requestId ?? null,
        previousWindowExists,
      };
    },
  },

  capabilityCallWriteCache: {
    kind: 'write',
    op: 'gateway.capability-call.write-cache',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof CallWriteCacheInputSchema> =>
      CallWriteCacheInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof CallWriteCacheInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as { readonly callId: string },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof CallWriteCacheInputSchema>) =>
        payload.callId,
      key: (result: { readonly callId: string }) => result.callId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof CallWriteCacheInputSchema>) => {
      writeCapabilityCallCacheInTx(ctx.tx, {
        workspaceId: payload.workspaceId,
        callId: payload.callId,
        runtimeCacheLineageRef: payload.runtimeCacheLineageRef,
        summary: payload.summary,
      });
      return { callId: payload.callId };
    },
  },

  workerRawOutputMutate: {
    kind: 'write',
    op: 'gateway.worker-raw-output.mutate',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof WorkerRawOutputMutateInputSchema> =>
      WorkerRawOutputMutateInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof WorkerRawOutputMutateInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) =>
      value as {
        readonly callId: string;
        readonly rawOutputBytes?: number;
        readonly exhausted?: boolean;
        readonly chargedBytes?: number;
      },
    answer: {
      requested: (
        _ctx: StorageReadContext,
        payload: z.infer<typeof WorkerRawOutputMutateInputSchema>
      ) => payload.callId,
      key: (result: { readonly callId: string }) => result.callId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof WorkerRawOutputMutateInputSchema>
    ) => {
      const scope = {
        workspaceId: payload.workspaceId,
        threadId: payload.threadId,
        turnId: payload.turnId,
      };
      switch (payload.action) {
        case 'initialize':
          initializeWorkerRawOutputInTx(ctx.tx, payload.workspaceId, payload.callId);
          return { callId: payload.callId };
        case 'observe': {
          const observed = observeWorkerRawOutputInTx(
            ctx.tx,
            scope,
            payload.callId,
            payload.positions
          );
          return { callId: payload.callId, ...observed };
        }
        case 'invalidate':
          invalidateWorkerRawOutputInTx(ctx.tx, scope, payload.callId);
          return { callId: payload.callId };
        case 'settle':
          settleWorkerRawOutputInTx(ctx.tx, scope, payload.callId, payload.complete);
          return { callId: payload.callId };
      }
    },
  },

  workerRawOutputRead: {
    kind: 'read',
    op: 'gateway.worker-raw-output.read',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof WorkerRawOutputReadInputSchema> =>
      WorkerRawOutputReadInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof WorkerRawOutputReadInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof WorkerRawOutputReadInputSchema>) => {
      const scope = {
        workspaceId: payload.workspaceId,
        threadId: payload.threadId,
        turnId: payload.turnId,
      };
      switch (payload.kind) {
        case 'summary': {
          const summary = readWorkerRawOutputInTx(ctx.tx, scope);
          if (payload.requireAvailable && summary.exhausted) {
            refuse('worker_raw_output_budget_exceeded', 'raw-output-budget');
          }
          return summary;
        }
        case 'admission-check': {
          const summary = readWorkerRawOutputInTx(ctx.tx, scope);
          if (summary.exhausted) {
            refuse('worker_raw_output_budget_exceeded', 'raw-output-budget');
          }
          const rows = ctx.tx.all<{
            schema_version: number;
            call_id: string;
            status: string;
            error_code: string | null;
          }>(
            `SELECT schema_version, call_id, status, error_code
             FROM capability_calls
             WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
               AND service_ref = 'worker-inference-gateway' AND call_id <> ?
               AND (status IN ('running', 'unknown') OR error_code = 'worker_raw_output_unavailable')`,
            scope.workspaceId,
            scope.threadId,
            scope.turnId,
            payload.excludeCallId
          );
          for (const row of rows) {
            readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
          }
          return {
            ...summary,
            previousCalls: rows.map((row) => ({
              callId: row.call_id,
              status: row.status,
              errorCode: row.error_code,
            })),
          };
        }
        case 'final-status':
          assertWorkerRawOutputFinalStatusInTx(ctx.tx, scope, payload.completion);
          return { ok: true as const };
      }
    },
  },

  turnReasoningEffortRead: {
    kind: 'read',
    op: 'gateway.turn-reasoning-effort.read',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof TurnReasoningEffortReadInputSchema> =>
      TurnReasoningEffortReadInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof TurnReasoningEffortReadInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as ReasoningEffort | null,
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof TurnReasoningEffortReadInputSchema>
    ) => {
      const owner = { kind: 'workspace' as const, workspaceId: payload.workspaceId };
      const turn = readTurnRow(ctx.tx, owner, payload.turnId);
      if (!turn || turn.turn.threadId !== payload.threadId) {
        refuse('recovery_required', 'turn-missing');
      }
      return (turn.stored.reasoningEffort ?? null) as ReasoningEffort | null;
    },
  },

  capabilityAdmissionProofRead: {
    kind: 'read',
    op: 'gateway.capability-call.admission-proof.read',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof AdmissionProofReadInputSchema> =>
      AdmissionProofReadInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof AdmissionProofReadInputSchema>) => scopeDbKey(payload),
    authorize: (
      ctx: StorageReadContext,
      payload: z.infer<typeof AdmissionProofReadInputSchema>
    ) => {
      assertScopeMatch(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as CapabilityAdmissionProofRead,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof AdmissionProofReadInputSchema>) =>
      readCapabilityAdmissionProofInTx(ctx.tx, payload.callId),
  },

  capabilityAdmissionProofList: {
    kind: 'read',
    op: 'gateway.capability-call.admission-proof.list',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof ScopeTargetSchema> =>
      ScopeTargetSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ScopeTargetSchema>) => scopeDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ScopeTargetSchema>) => {
      assertScopeMatch(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as readonly CapabilityAdmissionProofRead[],
    handler: (ctx: StorageReadContext, payload: z.infer<typeof ScopeTargetSchema>) => {
      const rows =
        payload.scope === 'workspace'
          ? ctx.tx.all<{ readonly callId: string }>(
              'SELECT call_id AS callId FROM capability_calls WHERE workspace_id = ? ORDER BY started_at ASC, call_id ASC',
              payload.workspaceId!
            )
          : ctx.tx.all<{ readonly callId: string }>(
              'SELECT call_id AS callId FROM capability_calls WHERE workspace_id IS NULL ORDER BY started_at ASC, call_id ASC'
            );
      return rows.map(({ callId }) => readCapabilityAdmissionProofInTx(ctx.tx, callId));
    },
  },
});

const gatewayOps = gatewayStorageOperations.ops;

/**
 * `end` is for the writes that record the end of a call that already runs. It resolves the selected
 * generation even during an archive drain; the worker enforces `whileArchiving`.
 */
async function resolveOwnerTarget(
  owner: CapabilityLedgerOwner,
  access: 'read' | 'write' | 'end'
): Promise<StorageDbTarget<'core' | 'workspace'>> {
  return owner.scope === 'workspace'
    ? workspaceTarget(owner.dataRoot, owner.workspaceId, {
        access: access === 'write' ? 'write' : 'read',
      })
    : coreTarget(owner.dataRoot);
}

/** Off-Main reader for one capability call's admission proof branch (S3 §§4.4, 5.1). */
export async function readCapabilityAdmissionProofOffMain(
  owner: CapabilityLedgerOwner,
  callId: string
): Promise<CapabilityAdmissionProofRead> {
  const target = await resolveOwnerTarget(owner, 'read');
  return getCoreStorageClient(owner.dataRoot).read(
    target,
    gatewayOps.capabilityAdmissionProofRead,
    {
      scope: owner.scope,
      ...(owner.scope === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
      callId,
    }
  );
}

/** Off-Main reader listing every capability call's admission proof in deterministic start order (S3 §§4.4, 5.2). */
export async function listCapabilityAdmissionProofsOffMain(
  owner: CapabilityLedgerOwner
): Promise<readonly CapabilityAdmissionProofRead[]> {
  const target = await resolveOwnerTarget(owner, 'read');
  return getCoreStorageClient(owner.dataRoot).read(
    target,
    gatewayOps.capabilityAdmissionProofList,
    {
      scope: owner.scope,
      ...(owner.scope === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
    }
  );
}

/** Off-Main wrapper for starting one capability call. */
export async function startCapabilityCallOffMain(
  owner: CapabilityLedgerOwner,
  input: {
    readonly callId?: string | undefined;
    readonly context: GatewayCallContext | ServerGatewayCallContext;
    /** The decision that let this call run or refused it. It is stored with the call or not at all. */
    readonly decision?: PreparedControlPermissionDecision | undefined;
    /** S3 §4.4 XOR admission proof: direct baseline snapshot OR governed decision ID, never both. */
    readonly admissionProof?: CapabilityCallAdmissionProof | undefined;
    /** When true, refuse starting the call unless a complete baseline or decision proof is supplied. */
    readonly requireAdmissionProof?: boolean | undefined;
    readonly auditLineage?: CapabilityAuditLineage | undefined;
    readonly systemPromptDigest?: string | undefined;
    readonly initializeRaw?: boolean | undefined;
    readonly actionReceipt?: ActionReceiptExtension | undefined;
    readonly actionApprovalId?: string | undefined;
    readonly actionSummary?: string | undefined;
    readonly now?: string | undefined;
  }
): Promise<StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>> {
  const target = await resolveOwnerTarget(owner, 'write');
  try {
    const { value } = await getCoreStorageClient(owner.dataRoot).write(
      target,
      gatewayOps.capabilityCallStart,
      {
        scope: owner.scope,
        ...(owner.scope === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
        callId: input.callId ?? allocateEntityId('cap'),
        context: input.context as z.infer<typeof CallContextInputSchema>,
        ...(input.decision !== undefined ? { decision: input.decision } : {}),
        ...(input.admissionProof !== undefined ? { admissionProof: input.admissionProof } : {}),
        ...(input.requireAdmissionProof !== undefined
          ? { requireAdmissionProof: input.requireAdmissionProof }
          : {}),
        ...(input.auditLineage !== undefined ? { auditLineage: input.auditLineage } : {}),
        ...(input.systemPromptDigest !== undefined
          ? { systemPromptDigest: input.systemPromptDigest }
          : {}),
        ...(input.initializeRaw !== undefined ? { initializeRaw: input.initializeRaw } : {}),
        ...(input.actionApprovalId ? { actionApprovalId: input.actionApprovalId } : {}),
        ...(input.actionSummary ? { actionSummary: input.actionSummary } : {}),
        ...(input.actionReceipt !== undefined ? { actionReceipt: input.actionReceipt } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
      }
    );
    return value;
  } catch (error) {
    rethrowRawOutputError(error);
  }
}

/** Off-Main wrapper for finishing one capability call (optionally with atomic usage + clearItem). */
export async function finishCapabilityCallOffMain(
  owner: CapabilityLedgerOwner,
  input: {
    readonly callId: string;
    readonly status: z.infer<typeof TerminalStatusSchema>;
    readonly errorCode?: string | null | undefined;
    readonly upstreamHttpStatus?: number | undefined;
    readonly refusedResultBytes?: number | undefined;
    readonly deliveredKnowledgeAnswer?: string | undefined;
    readonly actionReceipt?: ActionReceiptExtension | undefined;
    readonly schemaSnapshotId?: string | undefined;
    readonly auditLineage?: CapabilityAuditLineage | undefined;
    readonly clearItem?: boolean | undefined;
    readonly shown?: ShownCall | undefined;
    readonly usage?: {
      readonly call: StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>;
      readonly records: readonly UsageMeasurementInput[];
      readonly auditLineage?: CapabilityAuditLineage | undefined;
      readonly now?: string | undefined;
    };
    readonly now?: string | undefined;
  }
): Promise<void> {
  const target = await resolveOwnerTarget(owner, 'end');
  await getCoreStorageClient(owner.dataRoot).write(target, gatewayOps.capabilityCallFinish, {
    scope: owner.scope,
    ...(owner.scope === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
    callId: input.callId,
    status: input.status,
    ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
    ...(input.upstreamHttpStatus !== undefined
      ? { upstreamHttpStatus: input.upstreamHttpStatus }
      : {}),
    ...(input.refusedResultBytes !== undefined
      ? { refusedResultBytes: input.refusedResultBytes }
      : {}),
    ...(input.deliveredKnowledgeAnswer !== undefined
      ? { deliveredKnowledgeAnswer: input.deliveredKnowledgeAnswer }
      : {}),
    ...(input.actionReceipt !== undefined ? { actionReceipt: input.actionReceipt } : {}),
    ...(input.schemaSnapshotId !== undefined ? { schemaSnapshotId: input.schemaSnapshotId } : {}),
    ...(input.auditLineage !== undefined ? { auditLineage: input.auditLineage } : {}),
    ...(input.clearItem !== undefined ? { clearItem: input.clearItem } : {}),
    ...(input.shown !== undefined ? { shown: input.shown } : {}),
    ...(input.usage !== undefined
      ? {
          usage: {
            ...input.usage,
            call: {
              ...input.usage.call,
              context: input.usage.call.context as z.infer<typeof CallContextInputSchema>,
            },
            records: [...input.usage.records],
          },
        }
      : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
}

/** Off-Main wrapper looking up a unified external MCP Action write receipt by `(workspaceId, requestId)`. */
export async function findActionReceiptOffMain(
  owner: Extract<CapabilityLedgerOwner, { scope: 'workspace' }>,
  requestId: string
): Promise<{
  readonly callId: string;
  readonly status: string;
  readonly errorCode: string | null;
  readonly receipt: ActionReceiptExtension;
} | null> {
  const target = await workspaceTarget(owner.dataRoot, owner.workspaceId, { access: 'read' });
  return getCoreStorageClient(owner.dataRoot).read(target, gatewayOps.actionReceiptFind, {
    workspaceId: owner.workspaceId,
    requestId,
  });
}

/** Off-Main wrapper for recording usage measurements linked to a started call. */
export async function recordUsageOffMain(
  owner: CapabilityLedgerOwner,
  input: {
    readonly call: StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>;
    readonly records: readonly UsageMeasurementInput[];
    readonly auditLineage?: CapabilityAuditLineage | undefined;
    readonly now?: string | undefined;
  }
): Promise<string[]> {
  const target = await resolveOwnerTarget(owner, 'end');
  const { value } = await getCoreStorageClient(owner.dataRoot).write(
    target,
    gatewayOps.usageRecord,
    {
      scope: owner.scope,
      ...(owner.scope === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
      call: {
        ...input.call,
        context: input.call.context as z.infer<typeof CallContextInputSchema>,
      },
      records: [...input.records],
      ...(input.auditLineage !== undefined ? { auditLineage: input.auditLineage } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    }
  );
  return value.usageIds;
}

/** Off-Main wrapper for stamping an MCP schema snapshot id on a running Workspace call. */
export async function stampCapabilityCallSchemaSnapshotOffMain(
  dataRoot: string,
  workspaceId: string,
  callId: string,
  schemaSnapshotId: string
): Promise<void> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  await getCoreStorageClient(dataRoot).write(target, gatewayOps.capabilityCallStampSchema, {
    workspaceId,
    callId,
    schemaSnapshotId,
  });
}

/** Off-Main wrapper for appending or settling one Gateway route lineage entry. */
export async function writeGatewayRouteLineageOffMain(
  owner: CapabilityLedgerOwner,
  input: {
    readonly callId: string;
    readonly logicalModelId: string;
    readonly entry: GatewayRouteLineageEntry;
    readonly entryIndex?: number | undefined;
  }
): Promise<number> {
  const target = await resolveOwnerTarget(owner, 'write');
  const { value } = await getCoreStorageClient(owner.dataRoot).write(
    target,
    gatewayOps.capabilityCallWriteRouteLineage,
    {
      scope: owner.scope,
      ...(owner.scope === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
      callId: input.callId,
      logicalModelId: input.logicalModelId,
      entry: input.entry,
      ...(input.entryIndex !== undefined ? { entryIndex: input.entryIndex } : {}),
    }
  );
  return value.entryIndex;
}

/** Off-Main wrapper for recovering non-terminal capability calls after restart. */
export async function recoverRunningCapabilityCallsOffMain(
  owner: CapabilityLedgerOwner,
  now?: Date
): Promise<number> {
  const target = await resolveOwnerTarget(owner, 'end');
  const { value } = await getCoreStorageClient(owner.dataRoot).write(
    target,
    gatewayOps.capabilityCallRecoverRunning,
    {
      scope: owner.scope,
      ...(owner.scope === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
      ...(now ? { now: now.toISOString() } : {}),
    }
  );
  return value.recoveredCount;
}

/** Off-Main wrapper for listing capability calls (with optional caller-aware Thread visibility). */
export async function listCapabilityCallsOffMain(
  owner: CapabilityLedgerOwner,
  options: {
    readonly caller?: StorageCaller | undefined;
    readonly selection?: 'all' | 'unsettled' | undefined;
    readonly threadId?: string | undefined;
    readonly turnId?: string | undefined;
    readonly family?: CapabilityCallFamily | undefined;
    readonly filterVisibleThreads?: boolean | undefined;
  } = {}
): Promise<CapabilityCallLedgerRecord[]> {
  const target = await resolveOwnerTarget(owner, 'read');
  return getCoreStorageClient(owner.dataRoot).read(target, gatewayOps.capabilityCallList, {
    scope: owner.scope,
    ...(owner.scope === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
    caller: options.caller ?? CORE_CALLER,
    ...(options.selection !== undefined ? { selection: options.selection } : {}),
    ...(options.threadId !== undefined ? { threadId: options.threadId } : {}),
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
    ...(options.family !== undefined
      ? { family: options.family as z.infer<typeof CapabilityFamilySchema> }
      : {}),
    ...(options.filterVisibleThreads !== undefined
      ? { filterVisibleThreads: options.filterVisibleThreads }
      : {}),
  });
}

/** Off-Main wrapper for listing usage records (with optional caller-aware Thread visibility). */
export async function listUsageRecordsOffMain(
  owner: CapabilityLedgerOwner,
  options: {
    readonly caller?: StorageCaller | undefined;
    readonly filterVisibleThreads?: boolean | undefined;
  } = {}
): Promise<(UsageRecord | ServerUsageRecord)[]> {
  const target = await resolveOwnerTarget(owner, 'read');
  return getCoreStorageClient(owner.dataRoot).read(target, gatewayOps.usageList, {
    scope: owner.scope,
    ...(owner.scope === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
    caller: options.caller ?? CORE_CALLER,
    ...(options.filterVisibleThreads !== undefined
      ? { filterVisibleThreads: options.filterVisibleThreads }
      : {}),
  });
}

/** Off-Main wrapper for reading one paged Workspace usage/capability slice filtered by caller visibility. */
export async function readUsagePageOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  request: {
    readonly filter: {
      readonly turnId?: string | undefined;
      readonly itemId?: string | undefined;
      readonly capabilityCallId?: string | undefined;
    };
    readonly callsAfter?: { readonly startedAt: string; readonly id: string } | null | undefined;
    readonly usageAfter?: { readonly recordedAt: string; readonly id: string } | null | undefined;
    readonly limit?: number | undefined;
  }
): Promise<UsageEvidencePage> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, gatewayOps.usagePageRead, {
    workspaceId,
    caller,
    filter: request.filter,
    ...(request.callsAfter !== undefined ? { callsAfter: request.callsAfter } : {}),
    ...(request.usageAfter !== undefined ? { usageAfter: request.usageAfter } : {}),
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
  });
}

/** Off-Main wrapper for reading latest current-launch LLM usage. */
export async function readLatestCurrentLaunchLlmUsageOffMain(
  dataRoot: string,
  input: { readonly workspaceId: string; readonly threadId: string; readonly launchId: string }
): Promise<CurrentLaunchLlmUsage | null> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, gatewayOps.launchUsageLatest, input);
}

/** Off-Main wrapper for recording an observed live MCP tool schema snapshot. */
export async function recordMcpToolSchemaSnapshotOffMain(
  dataRoot: string,
  input: z.infer<typeof McpSchemaRecordInputSchema>
): Promise<string> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    gatewayOps.mcpSchemaRecord,
    input
  );
  return value.schemaSnapshotId;
}

/** Off-Main wrapper for reading MCP tool schema snapshots across all read modes. */
export async function readMcpToolSchemaSnapshotOffMain(
  dataRoot: string,
  input: z.infer<typeof McpSchemaReadInputSchema>
): Promise<unknown> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, gatewayOps.mcpSchemaRead, input);
}

/** Off-Main wrapper for checking Codex reset idempotency/pending audit state on Core DB. */
export async function checkCodexResetAuditOffMain(
  dataRoot: string,
  input: z.infer<typeof SubscriptionAuditCheckInputSchema>
): Promise<CodexResetAuditCheckResult> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    gatewayOps.subscriptionAuditCheck,
    input
  );
}

function rethrowRawOutputError(error: unknown): never {
  const refusalCode =
    error instanceof OperationError
      ? error.code
      : error instanceof ControlStoreWorkerError
        ? error.domain?.code
        : error instanceof StorageOperationRefusalError
          ? error.code
          : undefined;
  if (refusalCode === 'worker_raw_output_budget_exceeded') {
    throw new WorkerRawOutputBudgetExceededError({ cause: error });
  }
  if (refusalCode === 'worker_raw_output_pending') {
    throw new WorkerRawOutputPendingError({ cause: error });
  }
  if (refusalCode === 'worker_raw_output_authority') {
    throw new WorkerRawOutputAuthorityError({ cause: error });
  }
  throw error;
}

/** Off-Main wrapper for updating worker cache lineage fields on an existing capability call. */
export async function writeCapabilityCallCacheOffMain(
  dataRoot: string,
  input: z.infer<typeof CallWriteCacheInputSchema>
): Promise<void> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
  await getCoreStorageClient(dataRoot).write(target, gatewayOps.capabilityCallWriteCache, input);
}

/** Off-Main wrapper for observing one or more raw-output source positions in one write tx. */
export async function observeWorkerRawOutputOffMain(
  dataRoot: string,
  input: WorkerRawOutputScope & {
    readonly callId: string;
    readonly positions: readonly WorkerRawOutputPosition[];
  }
): Promise<{
  readonly rawOutputBytes: number;
  readonly exhausted: boolean;
  readonly chargedBytes: number;
}> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
  try {
    const { value } = await getCoreStorageClient(dataRoot).write(
      target,
      gatewayOps.workerRawOutputMutate,
      {
        action: 'observe',
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turnId: input.turnId,
        callId: input.callId,
        positions: [...input.positions],
      }
    );
    const observed = value as {
      readonly rawOutputBytes?: number;
      readonly exhausted?: boolean;
      readonly chargedBytes?: number;
    };
    return {
      rawOutputBytes: observed.rawOutputBytes ?? 0,
      exhausted: observed.exhausted ?? false,
      chargedBytes: observed.chargedBytes ?? 0,
    };
  } catch (error) {
    rethrowRawOutputError(error);
  }
}

/** Off-Main wrapper for marking a Worker raw-output proof unavailable. */
export async function invalidateWorkerRawOutputOffMain(
  dataRoot: string,
  scope: WorkerRawOutputScope,
  callId: string
): Promise<void> {
  const target = await workspaceTarget(dataRoot, scope.workspaceId, { access: 'write' });
  try {
    await getCoreStorageClient(dataRoot).write(target, gatewayOps.workerRawOutputMutate, {
      action: 'invalidate',
      workspaceId: scope.workspaceId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      callId,
    });
  } catch (error) {
    rethrowRawOutputError(error);
  }
}

/** Off-Main wrapper for settling a pending Worker raw-output proof. */
export async function settleWorkerRawOutputOffMain(
  dataRoot: string,
  scope: WorkerRawOutputScope,
  callId: string,
  complete: boolean
): Promise<void> {
  const target = await workspaceTarget(dataRoot, scope.workspaceId, { access: 'write' });
  try {
    await getCoreStorageClient(dataRoot).write(target, gatewayOps.workerRawOutputMutate, {
      action: 'settle',
      workspaceId: scope.workspaceId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      callId,
      complete,
    });
  } catch (error) {
    rethrowRawOutputError(error);
  }
}

/** Off-Main wrapper for reading Turn raw-output aggregate (and optionally enforcing budget). */
export async function readWorkerRawOutputOffMain(
  dataRoot: string,
  scope: WorkerRawOutputScope,
  options: { readonly requireAvailable?: boolean | undefined } = {}
): Promise<{ readonly rawOutputBytes: number; readonly exhausted: boolean }> {
  const target = await workspaceTarget(dataRoot, scope.workspaceId, { access: 'read' });
  try {
    return (await getCoreStorageClient(dataRoot).read(target, gatewayOps.workerRawOutputRead, {
      kind: 'summary',
      workspaceId: scope.workspaceId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      ...(options.requireAvailable ? { requireAvailable: true } : {}),
    })) as { readonly rawOutputBytes: number; readonly exhausted: boolean };
  } catch (error) {
    rethrowRawOutputError(error);
  }
}

/** Off-Main wrapper for checking raw-output budget + prior inference calls before Worker dispatch. */
export async function checkWorkerRawOutputAdmissionOffMain(
  dataRoot: string,
  scope: WorkerRawOutputScope,
  excludeCallId: string
): Promise<{
  readonly rawOutputBytes: number;
  readonly exhausted: boolean;
  readonly previousCalls: readonly {
    readonly callId: string;
    readonly status: string;
    readonly errorCode: string | null;
  }[];
}> {
  const target = await workspaceTarget(dataRoot, scope.workspaceId, { access: 'read' });
  try {
    return (await getCoreStorageClient(dataRoot).read(target, gatewayOps.workerRawOutputRead, {
      kind: 'admission-check',
      workspaceId: scope.workspaceId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      excludeCallId,
    })) as {
      readonly rawOutputBytes: number;
      readonly exhausted: boolean;
      readonly previousCalls: readonly {
        readonly callId: string;
        readonly status: string;
        readonly errorCode: string | null;
      }[];
    };
  } catch (error) {
    rethrowRawOutputError(error);
  }
}

/** Off-Main wrapper for verifying final raw-output coverage before Turn completion. */
export async function assertWorkerRawOutputFinalStatusOffMain(
  dataRoot: string,
  scope: WorkerRawOutputScope,
  completion: boolean
): Promise<void> {
  const target = await workspaceTarget(dataRoot, scope.workspaceId, { access: 'read' });
  try {
    await getCoreStorageClient(dataRoot).read(target, gatewayOps.workerRawOutputRead, {
      kind: 'final-status',
      workspaceId: scope.workspaceId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      completion,
    });
  } catch (error) {
    rethrowRawOutputError(error);
  }
}

/** Reads the reasoning effort that one Turn was admitted with, or null when it named none. */
export async function readTurnReasoningEffortOffMain(
  dataRoot: string,
  input: z.infer<typeof TurnReasoningEffortReadInputSchema>
): Promise<ReasoningEffort | null> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, gatewayOps.turnReasoningEffortRead, input);
}
