import { isAbsolute } from 'node:path';
import { types } from 'node:util';
import type { OpenKitAccessTokenScope } from '@openkit/app-api-schemas';
import {
  ApplyKnowledgeSchemaRequestSchema,
  type ApplyKnowledgeSchemaResponse,
  PreviewKnowledgeSchemaResponseSchema,
  type ServerEvidenceBundleRecord,
} from '@openkit/app-api-schemas';
import { AgentEnvironmentPackageSchema } from '@openkit/config-schema';
import {
  ActorRefSchema,
  AuditEventSchema,
  GatewayRouteLineageEntrySchema,
  KnowledgeBaseIdSchema,
  PolicyDocumentV1Schema,
  RequestIdSchema,
  UserActorRefSchema,
  type UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { z } from 'zod';
import type {
  ControlReviewCommandInput,
  ControlReviewCommandResult,
} from '../artifact-review-codecs.js';
import type {
  ControlAccessTokenLifecycle,
  ControlAccessTokenLifecycleResult,
} from '../auth/access-token-lifecycle-codecs.js';
import type {
  ControlBetterAuthInput,
  ControlBetterAuthResult,
} from '../auth/better-auth-codecs.js';
import type {
  ControlBootstrapConsume,
  ControlBootstrapConsumeResult,
} from '../auth/bootstrap-consume-codecs.js';
import type {
  ControlBootstrapEnsure,
  ControlBootstrapEnsureResult,
} from '../auth/bootstrap-ensure-codecs.js';
import type { Actor } from '../auth/identity.js';
import type { ControlLocalIdentity } from '../auth/local-identity-codecs.js';
import {
  type ControlNanoHostTransportInput,
  type ControlNanoHostTransportResult,
  ControlNanoHostTransportResultSchema,
} from '../auth/nanohost-transport-codecs.js';
import type { ScopeAdmissionFailure } from '../bootstrap/readiness.js';
import type {
  ControlAppResult,
  ControlAppScope,
  ControlAppWire,
} from '../generative-kernel/native-command-codecs.js';
import type { ControlGenerativePresentationWire } from '../generative-ui/native-publication-codecs.js';
import type { ControlExecutionJournalInput } from '../runtime/execution-journal.js';
import type { ExecutionStepRef } from '../runtime/execution-step-journal.js';
import type { ControlGoalCommandResult, ControlGoalInput } from '../runtime/goal-codecs.js';
import type { IdempotentCommandReceipt } from '../runtime/idempotent-command.js';
import type { ControlPendingCommandResult } from '../runtime/pending-requests.js';
import type { ProjectWorkerBackendCleanupCommand } from '../runtime/worker-backend-cleanup-codecs.js';
import type { WorkerBackendCleanupProjectionResult } from '../runtime/worker-backend-cleanup-projection.js';
import {
  type ControlWorkerRejectedEvidence,
  ControlWorkerRejectedEvidenceSchema,
} from '../runtime/worker-control-rejected-evidence-codecs.js';
import { WorkerImageSettlementSchema } from '../runtime/worker-image-settlements-codecs.js';
import type {
  ControlMaterialCommandResult,
  ControlMaterialWireInput,
} from '../workspace-materials.js';
import type {
  ControlAccessTokenVerification,
  ControlAccessTokenVerificationResult,
} from './access-token-verification-codecs.js';
import type { ControlAdminRecoveryInput } from './admin-recovery-codecs.js';
import type {
  ControlAutomationScanner,
  ControlAutomationScannerResult,
} from './automation-scanner-codecs.js';
import type {
  CommunicationWriterCommand,
  CommunicationWriterReply,
} from './communication-writer.js';
import type { ControlKernelStore } from './control-kernel-port.js';
import { CONTROL_PRODUCT_LIMITS } from './control-product-limits.js';
import type { ControlWriteReceiptAction } from './control-product-writer.js';
import {
  ChannelInboundEnvelopeSchema,
  ChannelInboundKeySchema,
  ChannelInboundOriginSchema,
  ChannelInboundOutcomeSchema,
  type ControlAdmissionInput,
  type ControlAdmissionResult,
  ControlKnowledgeAdmissionInputSchema,
  type ControlKnowledgeAdmissionResult,
  type CoreSchedulerRefusal,
  type CoreSchedulerResult,
  type CoreSchedulerWire,
  PairingAuditIntentSchema,
  WorkspaceQueueInputWriteSchema,
} from './control-store-admission-codecs.js';
import type {
  ControlCapabilityCommandResult,
  ControlCapabilityWireInput,
  ControlMcpItemCall,
} from './control-store-capability.js';
import { CONTROL_WORKER_LIMITS } from './control-store-config.js';
import {
  type ControlScalarText,
  ControlScalarTextSchema,
  commandInputHash,
  hashNanoHostRecoveryObservation,
  readControlScalarText,
} from './control-store-input.js';
import {
  controlKnowledgeContentSchema,
  decodeControlKnowledgeHead,
} from './control-store-knowledge-heads.js';
import type { ControlPendingPlan } from './control-store-pending-plan.js';
import type {
  ControlProductContentMount,
  ControlProductEntrySchema,
  ControlProductMutationSchema,
  ControlProductOwner,
  ControlProductTransition,
} from './control-store-product-records.js';
import type {
  ControlEventAppend,
  ControlEventAppendResult,
  ControlTerminalResult,
} from './control-store-products.js';
import {
  type ControlItemAppend,
  type ControlPendingTransition,
  type ControlPublicationInput,
  type ControlTerminalTransition,
  controlProductMetadataJson,
} from './control-store-publication-codecs.js';
import type {
  ControlRecoveryCaptureInput,
  ControlRecoveryCapturePinInput,
  ControlRecoveryCleanupInput,
  ControlRecoveryMoveOutInput,
  ControlRecoverySafetyInput,
  ControlRecoverySafetyResult,
} from './control-store-recovery.js';
import {
  type ControlCoreImageResult,
  ControlCoreImageResultSchema,
  type ControlCoreJournalInput,
  type ControlCoreJournalRefusalSchema,
  ControlCoreNanoHostAcceptedFinalResultSchema,
  ControlCoreNanoHostFinalDecisionSchema,
  type ControlCoreNanoHostResultInput,
  type ControlNanoHostAttemptAbandonmentInput,
  type ControlNanoHostFirstSubmissionInput,
  type ControlNanoHostFirstSubmissionResult,
  type ControlNanoHostPreparationReleaseInput,
  type ControlNanoHostReadyBindingPreparationReleaseInput,
  type ControlNanoHostTerminalReleaseInput,
  type ControlNanoHostUnusedPreparationReleaseInput,
  type ControlSandboxReleaseRefusalHandoffSchema,
  isNanoHostResultInput,
  type SandboxReleaseRefusalAttachmentSchema,
  type UndeliveredRefusalSuccessorSchema,
} from './core-journal-codecs.js';
import type { OriginalSlotMessage } from './core-write-command.js';
import {
  DECISION_CELL_BYTES,
  MAX_DECISION_GENERATION,
  type MultiStageDecisionPlan,
} from './core-write-decision-word.js';
import type {
  OpeningGeneration,
  WorkerBarrierEntry,
  WorkerBarrierKind,
  WorkerBarrierReply,
} from './core-write-lifecycle.js';
import {
  type CoreWritePerCallContext,
  type CoreWriteWireCommandEnvelope,
  type CoreWriteWireReplyEnvelope,
  isCoreWriteWireCommandEnvelope,
} from './core-write-ports.js';
import type { CoreWriteReadQueryMap, NanoHostCaptureGateInput } from './core-write-reads.js';
import type { HostTenureBinding } from './core-write-tenure.js';
import type {
  ControlInitializationScope,
  ControlPhysicalForecastFiles,
  ControlProvenanceInput,
  ControlSqlResult,
  ControlSqlRow,
  ControlSqlStatement,
  ControlSqlValue,
  ControlWorkerFailureCode,
  ServerOwnerDescriptor,
  UnscopedOpenFile,
} from './core-write-types.js';
import type { StoredHostDesiredSyncCoordinates } from './nanohost-desired-objects-codecs.js';

export {
  CONTROL_WORKER_LIMITS,
  type ControlInitializationScope,
  type ControlPhysicalForecastFiles,
  type ControlProvenanceInput,
  type ControlSqlResult,
  type ControlSqlRow,
  type ControlSqlStatement,
  type ControlSqlValue,
  type ControlWorkerFailureCode,
  hashNanoHostRecoveryObservation,
  type NanoHostCaptureGateInput,
  type ServerOwnerDescriptor,
  type UnscopedOpenFile,
};

import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type {
  LostReplyLiveWorkerObservation,
  PostCommitKillObservation,
  WorkerPauseCutpoint,
  WorkerPauseObservation,
  WorkerSeamTarget,
} from './core-write-test-seams.js';
import type { ControlEvaluationCandidate } from './evaluation-candidate-codecs.js';
import {
  type ControlExecutionAttemptInput,
  ControlExecutionAttemptRefusalSchema,
  type ControlExecutionAttemptResult,
} from './execution-attempt-codecs.js';
import {
  type ControlHarnessLifecycleInput,
  ControlHarnessLifecycleInputSchema,
  ControlHarnessLifecycleRefusalSchema,
  type ControlHarnessLifecycleResult,
  ControlHarnessLifecycleResultSchema,
} from './harness-lifecycle-codecs.js';
import { SPLIT_STORAGE_JOURNALS } from './migrate.js';
import type { NanoHostEpochPlacement } from './nanohost-epoch-invalidation.js';
import type { NanoHostRuntimeTargetTransition } from './nanohost-epoch-invalidation-codecs.js';
import type {
  NanoHostEpochKernelInput,
  NanoHostEpochKernelReply,
} from './nanohost-epoch-kernel-codecs.js';
import type { NanoHostEpochInvalidation, NanoHostEpochReceipt } from './nanohost-port.js';
import {
  NanoHostCleanupOccurrenceSchema,
  NanoHostHarnessCloseProofSchema,
  NanoHostUnenqueuedTurnStartSchema,
  NanoHostWorkerRecoveryState,
  NanoHostWorkerRetirementCoveredSchema,
  NanoHostWorkspaceCleanupProofSchema,
} from './nanohost-recovery-codecs.js';
import type {
  ControlPrivateWorkspaceInput,
  ControlPrivateWorkspaceRefusalSchema,
} from './private-workspace-codecs.js';
import type { ControlRemoteMcpAudit } from './remote-mcp-audit-codecs.js';
import type { RepairWorkerInput, RepairWorkerReply } from './repair-kernel-codecs.js';
import type {
  ControlResolvedAgentSetupInput,
  ControlResolvedAgentSetupRefusalSchema,
  ControlResolvedAgentSetupResult,
} from './resolved-agent-setup-codecs.js';
import type {
  RuntimePolicyPublicationInput,
  RuntimePolicyPublicationResult,
} from './runtime-policy-publication.js';
import {
  type ControlRuntimeTargetInput,
  ControlRuntimeTargetRefusalSchema,
  type ControlRuntimeTargetResult,
  ControlRuntimeTargetResultSchema,
} from './runtime-target-codecs.js';
import type { ControlScopedNotebookSqlInput } from './scoped-notebook-sql-codecs.js';
import type {
  ControlSecurityTrigger,
  ControlSecurityTriggerRefusalSchema,
  ControlSecurityTriggerResult,
} from './security-trigger-codecs.js';
import type { ControlServerAdminTokenDefault } from './server-admin-token-default-codecs.js';
import type {
  ServerCallAdmission,
  ServerWorkIntent,
  ServerWorkReceipt,
} from './server-work-port.js';
import type { StorageDecision, StorageResult } from './storage-owner.js';
import type { ControlThreadReadMembershipWire } from './thread-read-membership-codecs.js';
import type { ControlVaultInput, ControlVaultResult } from './vault-native-codecs.js';
import {
  ControlWorkObservationChunkInputSchema,
  ControlWorkObservationInputSchema,
  parseWorkObservationRecord,
} from './work-observation-codecs.js';
import { ObservationOmissionResultSchema } from './work-observation-collection.js';
import type {
  ControlWorkObservationCommandInput,
  ControlWorkObservationResult,
  RetainedWorkObservation,
} from './work-observations.js';
import {
  type ControlBackendSessionInput,
  ControlBackendSessionRefusalSchema,
  type ControlBackendSessionResult,
  ControlBackendSessionResultSchema,
} from './worker-backend-session-codecs.js';
import type {
  ControlWorkerFinalStatusInput,
  ControlWorkerFinalStatusRefusalSchema,
  ControlWorkerFinalStatusResult,
} from './worker-control-final-status-codecs.js';
import type {
  ControlWorkerHeartbeatInput,
  ControlWorkerHeartbeatRefusalSchema,
  ControlWorkerHeartbeatResult,
} from './worker-control-heartbeat-codecs.js';
import type {
  ControlWorkerRecordInput,
  ControlWorkerRecordRefusalSchema,
  ControlWorkerRecordResult,
} from './worker-control-record-codecs.js';
import {
  type ControlWorkerImageInput,
  ControlWorkerImageRefusalSchema,
} from './worker-image-codecs.js';
import {
  type ControlWorkerStorageInput,
  ControlWorkerStorageRefusalSchema,
  ControlWorkerStorageResultSchema,
} from './worker-storage-binding-codecs.js';
import {
  isWorkspaceAgentBootstrapRoot,
  WorkspaceAgentBootstrapSchema,
} from './workspace-agent-bootstrap-codec.js';
import type { ControlWorkspaceApplyPlan } from './workspace-apply-plan-codecs.js';
import type {
  ControlWorkspaceBackendHandoff,
  ControlWorkspaceBackendHandoffRefusalSchema,
  ControlWorkspaceBackendHandoffResult,
} from './workspace-backend-handoff-codecs.js';
import type {
  ControlWorkspaceBaseline,
  ControlWorkspaceBaselineRefusalSchema,
} from './workspace-baseline-codecs.js';
import type {
  ControlWorkspaceCapture,
  ControlWorkspaceCaptureRefusalSchema,
  ControlWorkspaceCaptureResult,
} from './workspace-capture-codecs.js';
import type {
  ControlWorkspaceDeletionInput,
  ControlWorkspaceDeletionResult,
} from './workspace-deletion-codecs.js';
import type {
  ControlRecoverySourceReactivationInput,
  ControlRecoverySourceReactivationRefusalSchema,
} from './workspace-reactivation-codecs.js';
import type { WorkspaceRecoveryCliReport } from './workspace-recovery-cli.js';
import type {
  ControlWorkspaceRecoveryDecision,
  ControlWorkspaceRecoveryDecisionRefusalSchema,
  ControlWorkspaceRecoveryDecisionResultSchema,
} from './workspace-recovery-decision-codecs.js';
import type {
  ControlRecoveryTargetPreparationInput,
  ControlRecoveryTargetRegistrationInput,
  ControlRecoveryTargetRegistrationRefusalSchema,
} from './workspace-recovery-target-codecs.js';
import type {
  ControlWorkspaceReviewDecision,
  ControlWorkspaceReviewFinish,
} from './workspace-review-codecs.js';
import {
  type ControlCoreSharing,
  ControlCoreSharingActorSchema,
  type ControlCoreSharingRefusal,
  type ControlCoreSharingResult,
} from './workspace-sharing-codecs.js';
import type {
  ControlWorkspaceStageReview,
  ControlWorkspaceStageReviewRefusalSchema,
} from './workspace-stage-review-codecs.js';
import type {
  ControlWorkspaceTakeover,
  ControlWorkspaceTakeoverRefusalSchema,
} from './workspace-takeover-codecs.js';

/** Internal wire version; effect-bearing initialization requires matching peers, not a retained-format migration. */
// Version 99 is the unsupported peer in the parent admission witness.
export const CONTROL_WORKER_VERSION = 101;

/** Non-retained inputs from the original Main Policy, Review and scope-admission owners. */
const schemaApplicationActor = ControlCoreSharingActorSchema.transform(
  (actor): Actor => ({
    kind: actor.kind,
    userId: actor.userId,
    ...(actor.sessionId !== undefined ? { sessionId: actor.sessionId } : {}),
    ...(actor.tokenId !== undefined ? { tokenId: actor.tokenId } : {}),
    ...(actor.tokenScope !== undefined ? { tokenScope: actor.tokenScope } : {}),
    ...(actor.tokenWorkspaceIds !== undefined
      ? { tokenWorkspaceIds: actor.tokenWorkspaceIds }
      : {}),
    ...(actor.adminTokenId !== undefined ? { adminTokenId: actor.adminTokenId } : {}),
  })
);

export const ControlSchemaApplicationFactsSchema = z
  .object({
    presentedActor: schemaApplicationActor,
    effectivePolicy: PolicyDocumentV1Schema,
    reviewRequiredPageIds: z.array(z.string()),
    scopeRefusals: z.array(
      z
        .object({
          scope: z.enum(['workspace', 'user']),
          id: z.string().min(1),
          check: z.enum(['layout', 'database', 'records', 'recovery', 'index', 'retired']),
          requiredFeature: z.string().optional(),
        })
        .strict()
        .transform(
          ({ requiredFeature, ...failure }): ScopeAdmissionFailure =>
            requiredFeature === undefined ? failure : { ...failure, requiredFeature }
        )
    ),
  })
  .strict();

/** The exact same synchronous supplier is used before posting and before physical admission. */
export type ControlSchemaApplicationFacts = z.infer<typeof ControlSchemaApplicationFactsSchema>;

const schemaApplicationReceipt = z
  .object({
    key: z.string().min(1),
    command: z.literal('knowledge.schema.apply'),
    requestId: RequestIdSchema,
    scope: z.record(z.string(), z.string()),
    inputHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    responseKind: z.literal('knowledge_schema_report'),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })
  .strict() satisfies z.ZodType<IdempotentCommandReceipt>;

/** One closed schema application; current authority and dependency decisions remain in native owners. */
export const ControlSchemaApplicationInputSchema = z
  .object({
    request: ApplyKnowledgeSchemaRequestSchema,
    requestActor: schemaApplicationActor,
    producer: UserActorRefSchema,
    receipt: schemaApplicationReceipt,
    candidateHead: z
      .object({
        workspaceId: WorkspaceIdSchema,
        knowledgeBaseId: KnowledgeBaseIdSchema,
        notebookCommit: z.string().min(1),
        schemaContent: controlKnowledgeContentSchema,
      })
      .strict()
      .transform((head, context) => {
        try {
          return decodeControlKnowledgeHead({ ...head, requiredFeatures: [] });
        } catch (cause) {
          try {
            logRedactedErrorCause('replaced_error', cause);
          } catch {
            // A cause log cannot replace the fixed result.
          }
          context.addIssue({ code: 'custom', message: 'Invalid Workspace Knowledge head.' });
          return z.NEVER;
        }
      }),
    facts: ControlSchemaApplicationFactsSchema,
  })
  .strict();

/** Complete typed payload transported through the original binary content account. */
export type ControlSchemaApplicationInput = z.infer<typeof ControlSchemaApplicationInputSchema>;

/** The original Workspace input reference and its bounded UTF-8 frame. */
export const ControlWorkspaceQueueInputWireSchema = WorkspaceQueueInputWriteSchema.omit({
  text: true,
})
  .extend(ControlScalarTextSchema.shape)
  .refine(
    (wire) =>
      wire.input.owner.workspaceId === wire.workspaceId &&
      wire.digest === `sha256:${wire.input.digest}` &&
      wire.byteLength <= CONTROL_PRODUCT_LIMITS.immutableBodyBytes &&
      Buffer.byteLength(JSON.stringify(wire)) <= CONTROL_PRODUCT_LIMITS.metadataBytes
  );

/** Exact original scalar frame; reports have no new per-report maximum. */
export const ControlSchemaApplicationWireSchema = ControlScalarTextSchema.extend({
  workspaceId: WorkspaceIdSchema,
}).strict();

/** Closed native envelope, separate from the complete schema application payload. */
export type ControlSchemaApplicationWire = z.infer<typeof ControlSchemaApplicationWireSchema>;

/** Decodes exact UTF-8 bytes and the original domain codecs before native computation. */
export function readControlSchemaApplicationInput(
  wire: ControlSchemaApplicationWire,
  content: ArrayBuffer
): ControlSchemaApplicationInput {
  const input = ControlSchemaApplicationInputSchema.parse(
    JSON.parse(readControlScalarText(wire, content))
  );
  if (
    input.request.workspaceId !== wire.workspaceId ||
    input.candidateHead.workspaceId !== wire.workspaceId
  )
    throw new TypeError('Schema application Workspace does not match its native owner.');
  return input;
}

/** Validated lifecycle facts; this wire carries neither SQL nor a new durable record. */
export type ControlBootAuditInput = z.infer<typeof AuditEventSchema> & {
  readonly createdAt: string;
  readonly occurredAt: string;
};

/** Physical copy sizes selected after admitted predecessors, while the original FIFO slot remains held. */
export const ControlPhysicalForecastSchema = z
  .object({
    version: z.literal(CONTROL_WORKER_VERSION),
    id: z.number().int().nonnegative().safe(),
    database: z.string().min(1),
    status: z.literal('physical-forecast'),
    files: z
      .array(
        z
          .object({
            path: z.string().refine(isAbsolute),
            publicationBytes: z.number().int().nonnegative().safe(),
          })
          .strict()
      )
      .min(1),
  })
  .strict()
  .refine(
    (forecast) =>
      new Set(forecast.files.map((file) => file.path)).size === forecast.files.length &&
      Buffer.byteLength(JSON.stringify(forecast)) <= CONTROL_PRODUCT_LIMITS.payloadBytes
  );

/** Synchronous admission answer for the existing request, never another queued operation. */
export const ControlPhysicalForecastDecisionSchema = z
  .object({
    version: z.literal(CONTROL_WORKER_VERSION),
    id: z.number().int().nonnegative().safe(),
    database: z.string().min(1),
    operation: z.literal('physical-forecast'),
    decision: z.enum(['admitted', 'no-space', 'unavailable', 'precondition']),
  })
  .strict();

/** Exact post-predecessor publication forecast on each affected filesystem. */
/** Exact admitted provenance sources; bytes stay on the affected filesystem, never in the message. */
export const ControlProvenanceInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    turnId: z.string().min(1),
    backend: z
      .object({
        kind: z.string(),
        placement: z.enum(['local', 'remote', 'unknown']),
        version: z.string().nullable(),
      })
      .strict(),
    collectedAt: z.string(),
    environmentPackage: AgentEnvironmentPackageSchema,
    files: z
      .array(
        z
          .object({
            path: z.string().refine(isAbsolute),
            relativePath: z.string().min(1),
            dev: z.string().regex(/^\d+$/),
            ino: z.string().regex(/^\d+$/),
            byteLength: z.number().int().nonnegative(),
            sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
          })
          .strict()
      )
      .max(66),
    normalizedBytes: z.number().int().nonnegative(),
    normalizedDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict();
/** Closed private preparation input for the existing native FIFO. */
/** Metadata acknowledgement is emitted only after its covering FULL commit. */
export const ControlProvenanceResultSchema = z.union([
  z.strictObject({
    complete: z.boolean(),
    indexBundleId: z.string().nullable(),
    rawBundleId: z.string(),
    runtimeEvidenceId: z.string(),
  }),
  ObservationOmissionResultSchema,
]);

/** Build results and defaults whose writes complete in the NanoHost file. */
export type NanoHostLocalWorkerImageInput =
  | Extract<ControlWorkerImageInput, { kind: 'environment' }>
  | {
      readonly kind: 'settlement';
      readonly value: Extract<ControlWorkerImageInput, { kind: 'settlement' }>['value'] & {
        readonly operation: 'image.build';
      };
    };

type BackendSessionTransition = Extract<ControlBackendSessionInput, { kind: 'transition' }>;

/** Original backend tuples whose SQL writes and decisions are local to NanoHost. */
export type NanoHostLocalBackendSessionInput =
  | Extract<ControlBackendSessionInput, { kind: 'handoff' }>
  | (BackendSessionTransition & {
      readonly toState: Exclude<BackendSessionTransition['toState'], 'launching'>;
    });

/** Original storage tuples after the caller's governing decision. */
export type NanoHostLocalWorkerStorageInput = Exclude<
  ControlWorkerStorageInput,
  { kind: 'purge-pending' }
>;

const nanoHostRecoveryClassification = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('transition'),
    toState: z.enum(['cleanup-pending', 'cleanup-failed', 'physical-cleaned']),
    target: ControlRuntimeTargetResultSchema.unwrap().strict(),
    cleanupOccurrence: NanoHostCleanupOccurrenceSchema.optional(),
    cleanupUnknownRequestId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    cleanupResult: z
      .discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('deleted'),
          requestId: z.string().regex(/^[a-f0-9]{64}$/),
        }),
        z.strictObject({
          kind: z.literal('idle-deleted'),
          requestId: z.string().regex(/^[a-f0-9]{64}$/),
          observedAt: z.iso.datetime({ precision: 3 }),
        }),
        NanoHostWorkspaceCleanupProofSchema,
        NanoHostHarnessCloseProofSchema,
        NanoHostWorkerRetirementCoveredSchema,
      ])
      .optional(),
  }),
  z.strictObject({ kind: z.literal('workspace-handoff') }),
  z.strictObject({ kind: z.literal('finish-cleanup') }),
]);

const nanoHostRecoveryClassificationInput = z
  .strictObject({
    dataRoot: z.string().min(1),
    coreIdentity: z.string().regex(/^\d+:\d+$/),
    attemptId: z.string().min(1),
    expectedPhase: z.enum(['closing', 'closed']),
    observationHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    expectedSession: ControlBackendSessionResultSchema,
    expectedRecovery: NanoHostWorkerRecoveryState,
    workspaceIdentity: z
      .string()
      .regex(/^\d+:\d+$/)
      .optional(),
    observedAt: z.iso.datetime({ precision: 3 }),
    classification: nanoHostRecoveryClassification,
  })
  .refine(
    ({ expectedPhase, classification }) =>
      expectedPhase === 'closing' || classification.kind === 'transition'
  )
  .refine(
    ({ workspaceIdentity, classification }) =>
      Boolean(workspaceIdentity) ===
      (classification.kind === 'transition' &&
        (classification.cleanupResult?.kind === 'workspace-cleaned' ||
          classification.cleanupResult?.kind === 'worker-retirement-covered' ||
          (classification.toState === 'physical-cleaned' &&
            classification.cleanupResult?.kind === 'harness-close')))
  );

const cleanupOnlyClassification = z.strictObject({
  dataRoot: z.string().min(1),
  coreIdentity: z.string().regex(/^\d+:\d+$/),
  workspaceIdentity: z.string().regex(/^\d+:\d+$/),
  attemptId: z.string().min(1),
  observationHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  readyBinding: z.literal(true).optional(),
  unenqueued: NanoHostUnenqueuedTurnStartSchema.optional(),
  observedAt: z.iso.datetime({ precision: 3 }),
  target: ControlRuntimeTargetResultSchema.unwrap().strict(),
  classification: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('retire-unused') }),
    z.strictObject({ kind: z.literal('claim'), occurrence: NanoHostCleanupOccurrenceSchema }),
    z.strictObject({ kind: z.literal('failed') }),
    z.strictObject({ kind: z.literal('create-failed') }),
    z.strictObject({ kind: z.literal('finish') }),
    z.strictObject({
      kind: z.literal('image'),
      decision: z.enum(['not-enqueued', 'result-consumed', 'origin-ended']),
    }),
    z.strictObject({
      kind: z.literal('result'),
      result: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('deleted'),
          requestId: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      ]),
    }),
  ]),
});

const nanoHostPreparedImageResult = z.strictObject({
  settlement: WorkerImageSettlementSchema,
  target: ControlCoreImageResultSchema.shape.target,
  acquisitionDecisionDigest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .optional(),
});

const nanoHostHarnessTurnInput = ControlHarnessLifecycleInputSchema.refine(
  (
    input
  ): input is Extract<
    ControlHarnessLifecycleInput,
    {
      kind:
        | 'operation.queue'
        | 'operation.dispatch'
        | 'operation.settle'
        | 'session-binding.open'
        | 'runtime.create'
        | 'sandbox.retire-unused-turn'
        | 'sandbox.seal-stopped-ingress'
        | 'sandbox.dispose-idle-members'
        | 'sandbox.remove-by-binding'
        | 'sandbox.remove-for-harness'
        | 'worker-retirement.cover'
        | 'harness.claim-idle-capture-drain';
    }
  > =>
    input.kind === 'operation.queue' ||
    input.kind === 'operation.dispatch' ||
    input.kind === 'operation.settle' ||
    input.kind === 'session-binding.open' ||
    input.kind === 'runtime.create' ||
    input.kind === 'sandbox.retire-unused-turn' ||
    input.kind === 'sandbox.seal-stopped-ingress' ||
    input.kind === 'sandbox.dispose-idle-members' ||
    input.kind === 'sandbox.remove-by-binding' ||
    input.kind === 'sandbox.remove-for-harness' ||
    input.kind === 'worker-retirement.cover' ||
    input.kind === 'harness.claim-idle-capture-drain'
);

const nanoHostIdleSandboxInput = ControlHarnessLifecycleInputSchema.refine(
  (
    input
  ): input is Extract<
    ControlHarnessLifecycleInput,
    { kind: 'sandbox.claim-idle-drain' | 'sandbox.restore-admission' }
  > => input.kind === 'sandbox.claim-idle-drain' || input.kind === 'sandbox.restore-admission'
);
const nanoHostIdleSandboxAuthority = z.strictObject({
  target: ControlCoreImageResultSchema.shape.target,
  rollback: z
    .strictObject({
      sandboxBindingRef: z.string().min(1),
      claimedAt: z.iso.datetime(),
    })
    .optional(),
});

/** Capture gate scope: one attempt and its required boundary, or every anchor on one Sandbox. */
const _nanoHostCaptureGateInput = z.union([
  z.strictObject({
    attemptId: z.string().min(1),
    requiredBoundary: z.enum(['turn-end', 'release', 'successor']),
    successorAttemptId: z.string().min(1).optional(),
  }),
  z.strictObject({ sandboxBindingRef: z.string().min(1) }),
]);
/** Original local tuples posted only on a specific acknowledged NanoHost opening. */
export type NanoHostOwnerMutation =
  | {
      readonly kind: 'task-ingress-close';
      readonly input: Extract<ControlExecutionJournalInput, { kind: 'task-retirement' }>;
      readonly coreIdentity: string;
      readonly workspaceIdentity: string;
    }
  | {
      readonly kind: 'transport';
      readonly input: ControlNanoHostTransportInput;
      readonly coreIdentity?: string;
    }
  | { readonly kind: 'runtime-target'; readonly input: NanoHostRuntimeTargetTransition }
  | {
      readonly kind: 'runtime-target-close';
      readonly occurrenceId: string;
      readonly targetId: string;
      readonly closedGeneration: number;
      readonly authoritativeGeneration: number | null;
    }
  | { readonly kind: 'begin-retirement'; readonly input: NanoHostEpochPlacement }
  | { readonly kind: 'stage-invalidation'; readonly input: NanoHostEpochInvalidation }
  | {
      readonly kind: 'settle-invalidation';
      readonly input: NanoHostEpochReceipt;
      readonly coveredPlacement?: NanoHostEpochPlacement;
    }
  | {
      readonly kind: 'harness-lifecycle';
      readonly input: z.output<typeof ControlHarnessLifecycleInputSchema.nanoHostLocal>;
    }
  | {
      readonly kind: 'harness-turn-lifecycle';
      readonly input: z.output<typeof nanoHostHarnessTurnInput>;
      readonly coreIdentity: string;
      readonly workspaceIdentity?: string;
    }
  | {
      readonly kind: 'sandbox-release-refusal-drain';
      readonly executionId: string;
      readonly coreIdentity: string;
    }
  | {
      readonly kind: 'sandbox-release-refusal-detach';
      readonly input: z.output<typeof ControlSandboxReleaseRefusalHandoffSchema>;
      readonly attachment: z.output<typeof SandboxReleaseRefusalAttachmentSchema> | null;
      readonly coreIdentity: string;
      readonly workspaceIdentity: string;
    }
  | {
      readonly kind: 'undelivered-refusal-successor';
      readonly input: z.output<typeof UndeliveredRefusalSuccessorSchema>;
      readonly coreIdentity: string;
      readonly workspaceIdentity: string;
    }
  | {
      readonly kind: 'harness-idle-sandbox';
      readonly input: z.output<typeof nanoHostIdleSandboxInput>;
      readonly coreIdentity: string;
      readonly authority: z.output<typeof nanoHostIdleSandboxAuthority>;
    }
  | { readonly kind: 'worker-image'; readonly input: NanoHostLocalWorkerImageInput }
  | {
      readonly kind: 'prepared-image-result';
      readonly input: z.infer<typeof nanoHostPreparedImageResult>;
    }
  | {
      readonly kind: 'backend-session';
      readonly input: NanoHostLocalBackendSessionInput;
      readonly coreIdentity?: string;
    }
  | {
      readonly kind: 'backend-session-materialize';
      readonly input: Extract<ControlBackendSessionInput, { kind: 'materializing' }>;
      readonly coreIdentity: string;
    }
  | {
      readonly kind: 'recovery-classification';
      readonly input: z.infer<typeof nanoHostRecoveryClassificationInput>;
    }
  | {
      readonly kind: 'cleanup-only-classification';
      readonly input: z.infer<typeof cleanupOnlyClassification>;
    }
  | {
      readonly kind: 'worker-storage-binding';
      readonly input: NanoHostLocalWorkerStorageInput;
      readonly requireSandboxBindingRef?: true;
      readonly attachmentAuthority?: {
        readonly attemptId: string;
        readonly coreIdentity: string;
        readonly precondition?: {
          readonly expectedAttemptOperationId?: string | undefined;
          readonly expectedAttemptBindingRef?: string | undefined;
          readonly expectedAttemptInputRef?: string | undefined;
          readonly expectedAttemptLaunchId?: string | undefined;
          readonly expectedAttemptBackendId?: string | undefined;
          readonly expectedTarget?:
            | {
                readonly targetId: string;
                readonly connectionGeneration: number;
                readonly deploymentId: string;
                readonly identityId: string;
                readonly physicalEpoch: string | null;
              }
            | undefined;
          readonly expectedPriorRevision?: number | null | undefined;
          readonly expectedAttachmentGeneration?: number | undefined;
          readonly expectedSandboxBindingRef?: string | undefined;
          readonly expectedContributors?:
            | {
                readonly contributors: readonly {
                  readonly contributorRef: string;
                  readonly workspaceId: string;
                  readonly responsibleUserId: string;
                  readonly threadId: string;
                }[];
                readonly proof: CoreWriteReadQueryMap['nanohost.core-workspace-storage-audience']['result']['proof'];
              }
            | undefined;
        };
      };
      readonly purgeAuthority?: {
        readonly coreIdentity: string;
        readonly actor: {
          readonly kind: 'local' | 'session' | 'token';
          readonly userId: string;
          readonly adminTokenId?: string | null | undefined;
          readonly tokenId?: string | undefined;
          readonly tokenScope?: OpenKitAccessTokenScope | undefined;
          readonly tokenWorkspaceIds?: readonly string[] | undefined;
        };
        readonly workspaceId: string;
        readonly expectedBinding?: {
          readonly revision: number;
          readonly attachmentGeneration: number;
          readonly runtimeTargetId: string;
          readonly deploymentId: string;
          readonly scopeDigest: string;
          readonly layoutDigest: string;
        };
      };
      readonly reservation?: {
        readonly attemptId: string;
        readonly coreIdentity: string;
        readonly incarnationId: string;
        readonly sandboxId: string;
      };
    }
  | {
      readonly kind: 'worker-storage-purge';
      readonly input: Extract<ControlWorkerStorageInput, { kind: 'purge-pending' }>;
      readonly coreIdentity: string;
      readonly purgeAuthority?: {
        readonly actor: {
          readonly kind: 'local' | 'session' | 'token';
          readonly userId: string;
          readonly adminTokenId?: string | null | undefined;
          readonly tokenId?: string | undefined;
          readonly tokenScope?: OpenKitAccessTokenScope | undefined;
          readonly tokenWorkspaceIds?: readonly string[] | undefined;
        };
        readonly workspaceId: string;
      };
    };

const nanoHostTargetResultSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('ready'), value: ControlRuntimeTargetResultSchema }),
  z.strictObject({
    state: z.literal('unavailable'),
    owner: z.literal('nanohost'),
    reason: z.enum([
      'disabled',
      'missing',
      'unsupported',
      'corrupt',
      'full',
      'migration-failed',
      'recovery-required',
    ]),
  }),
]) satisfies z.ZodType<StorageResult<'nanohost', ControlRuntimeTargetResult>>;

const nanoHostOwnerResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('task-ingress-close'), value: z.null() }),
  z.strictObject({ kind: z.literal('transport'), value: ControlNanoHostTransportResultSchema }),
  z.strictObject({ kind: z.literal('runtime-target'), value: nanoHostTargetResultSchema }),
  z.strictObject({ kind: z.literal('runtime-target-close'), value: nanoHostTargetResultSchema }),
  z.strictObject({ kind: z.literal('begin-retirement'), value: z.null() }),
  z.strictObject({ kind: z.literal('stage-invalidation'), value: z.null() }),
  z.strictObject({ kind: z.literal('settle-invalidation'), value: z.null() }),
  z.strictObject({
    kind: z.literal('harness-lifecycle'),
    value: z
      .enum([
        'dispatch',
        'wait',
        'result_only_fallback',
        'expired_to_lost',
        'inactive',
        'incomplete',
      ])
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('harness-turn-lifecycle'),
    value: ControlHarnessLifecycleResultSchema,
  }),
  z.strictObject({ kind: z.literal('sandbox-release-refusal-drain'), value: z.null() }),
  z.strictObject({ kind: z.literal('undelivered-refusal-successor'), value: z.null() }),
  z.strictObject({ kind: z.literal('sandbox-release-refusal-detach'), value: z.null() }),
  z.strictObject({ kind: z.literal('harness-idle-sandbox'), value: z.null() }),
  z.strictObject({ kind: z.literal('worker-image'), value: z.null() }),
  z.strictObject({ kind: z.literal('prepared-image-result'), value: z.null() }),
  z.strictObject({ kind: z.literal('backend-session'), value: ControlBackendSessionResultSchema }),
  z.strictObject({
    kind: z.literal('backend-session-materialize'),
    value: ControlBackendSessionResultSchema,
  }),
  z.strictObject({
    kind: z.literal('recovery-classification'),
    value: ControlBackendSessionResultSchema,
  }),
  z.strictObject({
    kind: z.literal('cleanup-only-classification'),
    value: ControlBackendSessionResultSchema,
  }),
  z.strictObject({
    kind: z.literal('worker-storage-binding'),
    value: ControlWorkerStorageResultSchema,
  }),
  z.strictObject({
    kind: z.literal('worker-storage-purge'),
    value: ControlWorkerStorageResultSchema,
  }),
]);

/** Correlates the original tuple's local result with the covering FULL acknowledgement. */
export type NanoHostOwnerMutationResult =
  | Exclude<
      z.infer<typeof nanoHostOwnerResultSchema>,
      { kind: 'worker-storage-binding' | 'worker-storage-purge' }
    >
  | {
      readonly kind: 'worker-storage-binding';
      readonly value: import('../runtime/worker-storage-binding-records.js').WorkerStorageBinding;
    }
  | {
      readonly kind: 'worker-storage-purge';
      readonly value: import('../runtime/worker-storage-binding-records.js').WorkerStorageBinding;
    };

/** An execution close may carry one exact observation from the admitted Native file. */
const nanoHostRecoveryClose = z.strictObject({
  coreOpeningRequestId: z.number().int().nonnegative().safe(),
  ownerIdentity: z.string().regex(/^\d+:\d+$/),
  expectedPhase: z.enum(['open', 'closing', 'closed']),
  observationHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  /** K8b: the final decision this close consumes, rechecked in the same Core transaction. */
  finalHash: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
});

/** K8b: a capture publication may carry the accepted-final commitment it consumes, with both pinned peers. */
const nanoHostProofPeers = z.strictObject({
  coreIdentity: z.string().regex(/^\d+:\d+$/),
  nanoHostIdentity: z.string().regex(/^\d+:\d+$/),
});
export type NanoHostProofPeers = z.infer<typeof nanoHostProofPeers>;

const nanoHostFinalGuard = nanoHostProofPeers.extend({
  attemptId: z.string().min(1).max(256),
  commitmentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

/** The pinned peers and the commitment that one guarded capture publication consumes. */
export type NanoHostFinalGuard = z.infer<typeof nanoHostFinalGuard>;

const nanoHostDecisionPeers = z.strictObject({
  nanoHostIdentity: z.string().regex(/^\d+:\d+$/),
  workspaceIdentity: z.string().regex(/^\d+:\d+$/),
});

const nanoHostCoreReadPeer = z.strictObject({
  openingRequestId: z.number().int().nonnegative().safe(),
  ownerIdentity: z.string().regex(/^\d+:\d+$/),
});

const nanoHostFinalStage = z.discriminatedUnion('kind', [
  nanoHostCoreReadPeer.extend({ kind: z.literal('intake') }),
  nanoHostCoreReadPeer.extend({ kind: z.literal('observe') }),
  z.strictObject({
    kind: z.literal('settle'),
    coreIdentity: z.string().regex(/^\d+:\d+$/),
    decision: ControlCoreNanoHostFinalDecisionSchema,
  }),
]);

const nanoHostFinalCoreResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('intake'), value: ControlCoreNanoHostFinalDecisionSchema }),
  z.strictObject({
    kind: z.literal('observe'),
    value: ControlCoreNanoHostAcceptedFinalResultSchema,
  }),
]);

/**
 * K8b: one hash of the final decision that a recovery mutation consumes. Its writer recomputes the same
 * decision from its pinned snapshots and compares this hash before it commits.
 */
export function hashNanoHostFinalDecision(decision: unknown): string {
  return commandInputHash(decision);
}

const nanoHostOwnerOperation = { operation: z.literal('nanohost-owner') };
/** Existing domain refusals on the captured NanoHost wire operation. */
export const NanoHostOwnerRefusalSchema = z.union([
  z.strictObject({
    ...nanoHostOwnerOperation,
    code: z.literal('deployment_admin_required'),
    message: z.string(),
    status: z.literal(403),
  }),
  ControlRuntimeTargetRefusalSchema.extend(nanoHostOwnerOperation),
  ControlHarnessLifecycleRefusalSchema.extend(nanoHostOwnerOperation),
  ControlWorkerImageRefusalSchema.extend(nanoHostOwnerOperation),
  ControlBackendSessionRefusalSchema.extend(nanoHostOwnerOperation),
  ControlWorkerStorageRefusalSchema.extend(nanoHostOwnerOperation),
]);

const communicationKernelInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('reserve'), envelope: ChannelInboundEnvelopeSchema }),
  z.strictObject({ kind: z.literal('bind'), origin: ChannelInboundOriginSchema }),
  z.strictObject({
    kind: z.literal('settle'),
    envelope: ChannelInboundEnvelopeSchema,
    outcome: ChannelInboundOutcomeSchema,
  }),
  z.strictObject({ kind: z.literal('inspect'), key: ChannelInboundKeySchema }),
  z.strictObject({
    kind: z.literal('relay-audit'),
    intent: PairingAuditIntentSchema,
    event: AuditEventSchema,
  }),
  z.strictObject({ kind: z.literal('inspect-audit'), intent: PairingAuditIntentSchema }),
]);

export type CommunicationKernelInput = z.infer<typeof communicationKernelInputSchema>;

type KernelValue<Result> =
  Extract<Awaited<Result>, { state: 'ready' }> extends {
    value: infer Value;
  }
    ? Value
    : never;

export type CommunicationKernelReply =
  | { kind: 'reserve'; value: KernelValue<ReturnType<ControlKernelStore['reserveChannelInbound']>> }
  | { kind: 'bind'; value: KernelValue<ReturnType<ControlKernelStore['bindChannelInboundOrigin']>> }
  | { kind: 'settle'; value: KernelValue<ReturnType<ControlKernelStore['settleChannelInbound']>> }
  | { kind: 'inspect'; value: KernelValue<ReturnType<ControlKernelStore['inspectChannelInbound']>> }
  | { kind: 'relay-audit'; value: KernelValue<ReturnType<ControlKernelStore['relayPairingAudit']>> }
  | {
      kind: 'inspect-audit';
      value: KernelValue<ReturnType<ControlKernelStore['inspectPairingAudit']>>;
    };

const receiptHold = z.strictObject({ state: z.enum(['conflict', 'unknown']) });
const receiptAbsent = z.strictObject({ state: z.literal('absent') });

const serverWorkDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const serverWorkIntentFields = {
  deploymentId: z.string().min(1),
  sourceOwner: z.literal('server-work'),
  occurrenceKey: z.string().min(1),
  requestId: z.string().min(1),
  expectedGeneration: z.string().min(1).nullable(),
  inputDigest: serverWorkDigest,
};
const serverWorkTarget = z.strictObject({
  actor: ActorRefSchema,
  credentialRef: z.string().min(1).nullable(),
  recordRef: z.string().min(1),
});
const serverThreadTarget = serverWorkTarget.extend({ threadId: z.string().min(1) });
const serverCallTarget = serverWorkTarget.extend({ callId: z.string().min(1) });
const serverCallAdmission = z.strictObject({
  ...serverWorkIntentFields,
  verb: z.literal('admit-call'),
  target: serverCallTarget.extend({
    threadId: z.string().min(1).nullable(),
    turnId: z.string().min(1).nullable(),
    routeRef: z.string().min(1),
    budgetRef: z.string().min(1).nullable(),
  }),
});
const serverWorkIntent = z.union([
  z.strictObject({
    ...serverWorkIntentFields,
    verb: z.literal('admit-thread'),
    target: serverThreadTarget,
  }),
  z.strictObject({
    ...serverWorkIntentFields,
    verb: z.enum(['admit-turn', 'settle-turn']),
    target: serverThreadTarget.extend({ turnId: z.string().min(1) }),
  }),
  serverCallAdmission,
  z.strictObject({
    ...serverWorkIntentFields,
    verb: z.enum(['settle-call', 'settle-usage']),
    target: serverCallTarget,
  }),
]);
const serverWorkAppliedReceipt = z.strictObject({
  intent: serverWorkIntent,
  receiptDigest: serverWorkDigest,
  disposition: z.literal('applied'),
  result: z.strictObject({ decisionRef: z.string().min(1) }),
});
const serverWorkReceipt = z.discriminatedUnion('disposition', [
  serverWorkAppliedReceipt,
  z.strictObject({
    intent: serverWorkIntent,
    receiptDigest: serverWorkDigest,
    disposition: z.literal('refused'),
    reason: z.string().min(1),
  }),
]);
const serverWorkKernelInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('inspect'), intent: serverWorkIntent }),
  z.strictObject({
    kind: z.literal('decide'),
    intent: serverWorkIntent,
    ownerIdentity: z.string().regex(/^\d+:\d+$/),
  }),
]);

/** Exact original intent and the admitted file identity required for a first decision. */
export type ServerWorkKernelInput = z.infer<typeof serverWorkKernelInputSchema>;

const serverWorkSettled = z.strictObject({
  state: z.literal('settled'),
  receipt: serverWorkReceipt,
});
const serverWorkKernelReplySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('decide'),
    value: z.union([receiptHold, serverWorkSettled]),
  }),
  z.strictObject({
    kind: z.literal('inspect'),
    value: z.union([receiptHold, receiptAbsent, serverWorkSettled]),
  }),
]);

/** The original decision or inspection returned by the Core worker. */
export type ServerWorkKernelReply = z.infer<typeof serverWorkKernelReplySchema>;

const serverWorkTurnAdmission = z.strictObject({
  ...serverWorkIntentFields,
  verb: z.literal('admit-turn'),
  target: serverThreadTarget.extend({ turnId: z.string().min(1) }),
});
const serverKnowledgeCommand = z.strictObject({
  input: ControlKnowledgeAdmissionInputSchema,
  deploymentId: z.string().min(1),
  credentialRef: z.string().min(1).nullable(),
  originalInput: z.string().max(CONTROL_PRODUCT_LIMITS.payloadBytes),
});
const serverWorkRouteLineage = z.strictObject({
  logicalModelId: z.string().min(1),
  entry: GatewayRouteLineageEntrySchema,
  entryIndex: z.number().int().nonnegative().optional(),
});

const serverWorkObservation = z.strictObject({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  observation: z.record(z.string(), z.unknown()),
  deferBodyPublication: z.literal(true).optional(),
  bodies: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        mediaType: z.string().min(1),
        boundary: z.string().min(1),
        byteLength: z
          .number()
          .int()
          .min(0)
          .max(16 * 1024 * 1024),
      })
    )
    .max(CONTROL_PRODUCT_LIMITS.entries),
});

export type ServerWorkOwnerMutation =
  | { readonly kind: 'stage'; readonly intent: ServerWorkIntent; readonly payload: string }
  | { readonly kind: 'settle'; readonly receipt: ServerWorkReceipt }
  | {
      readonly kind: 'claim-contact';
      readonly receipt: Extract<ServerWorkReceipt<ServerCallAdmission>, { disposition: 'applied' }>;
    }
  | { readonly kind: 'stage-knowledge'; readonly input: z.infer<typeof serverKnowledgeCommand> }
  | {
      readonly kind: 'append-observation';
      readonly admission: z.infer<typeof serverWorkTurnAdmission>;
      readonly input: z.infer<typeof serverWorkObservation>;
    }
  | {
      readonly kind: 'write-route-lineage';
      readonly receipt: Extract<ServerWorkReceipt<ServerCallAdmission>, { disposition: 'applied' }>;
      readonly input: z.infer<typeof serverWorkRouteLineage>;
    }
  | {
      readonly kind: 'publish-turn-progress';
      readonly admission: z.infer<typeof serverWorkTurnAdmission>;
      readonly input: {
        readonly products: readonly z.infer<typeof ControlProductMutationSchema>[];
        readonly entries: readonly z.infer<typeof ControlProductEntrySchema>[];
      };
    }
  | { readonly kind: 'publish-containment'; readonly record: ServerEvidenceBundleRecord };

const serverWorkOwnerResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('stage'), value: z.null() }),
  z.strictObject({ kind: z.literal('settle'), value: z.null() }),
  z.strictObject({
    kind: z.literal('stage-knowledge'),
    value: z.strictObject({
      intent: serverWorkTurnAdmission,
      busy: z.boolean(),
      replayed: z.boolean(),
    }),
  }),
  z.strictObject({ kind: z.literal('publish-turn-progress'), value: z.null() }),
  z.strictObject({
    kind: z.literal('append-observation'),
    value: z.union([
      ObservationOmissionResultSchema,
      z.strictObject({
        disposition: z.enum(['committed', 'duplicate']),
        observation: z.custom<RetainedWorkObservation['observation']>((value) => {
          try {
            parseWorkObservationRecord(value);
            return true;
          } catch {
            return false;
          }
        }),
      }),
    ]),
  }),
  z.strictObject({ kind: z.literal('write-route-lineage'), value: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal('publish-containment'), value: z.null() }),
  z.strictObject({
    kind: z.literal('claim-contact'),
    value: z.strictObject({ state: z.enum(['claimed-now', 'refused', 'inspect-original']) }),
  }),
]);

/** One result from the original Server work mutation's covering FULL commit. */
export type ServerWorkOwnerMutationResult = z.infer<typeof serverWorkOwnerResultSchema>;

/** Typed map from real `ControlWorkerCommand['operation']` to its wire command shape. */
export type CoreWriteOperationCommand<
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> = Extract<ControlWorkerCommand, { readonly operation: Op }>;

type OkControlWorkerReplyMember = Extract<ControlWorkerReply, { readonly status: 'ok' }>;

/** Distributes across `ControlWorkerReply` ok members so every operation maps to a non-never ok reply. */
export type CoreWriteOperationOkReply<
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> = OkControlWorkerReplyMember extends infer Member
  ? Member extends { readonly operation: infer MemberOp }
    ? Op extends MemberOp
      ? Omit<Member, 'operation'> & { readonly operation: Op }
      : never
    : never
  : never;

/**
 * Trusted internal database-worker requests.
 *
 * An id is transient message correlation, never a replacement command receipt. A database key denotes an already-admitted physical scope, not new ownership. The host must cap outstanding writes before postMessage using the same pending bound: a worker-side cap alone cannot bound a blocked MessagePort's backlog. The typed NanoHost observations use an exact query-only connection on the owner worker.
 */
export type ControlWorkerCommand =
  | { readonly operation: 'shutdown-readers' }
  | {
      readonly operation: 'shutdown';
      readonly coldUsers?: readonly [identity: string, path: string][];
    }
  | ({ readonly database: string } & (
      | {
          readonly operation: 'open';
          /** Absolute admitted path. Only split owner provisioning can create its parent. */
          readonly path: string;
          /** Explicit fresh-scope admission; false must never initialize a missing database. */
          readonly create: boolean;
          /** Apply the existing scope journal before opening completes; never bypass app recovery. */
          readonly initialize?: ControlInitializationScope;
          /** Explicit admitted product owner; absent on legacy primitive-only fixture scopes. */
          readonly productOwner?: ControlProductOwner;
          /** Exact App physical binding, never a retained product owner. */
          readonly physicalScope?: ControlAppScope;
          /** Independent service or extension writer with no legacy raw SQL entry. */
          readonly serverOwner?: ServerOwnerDescriptor;
          /** Trusted existing-owner migration under writer exclusion, with a verified pre-DDL copy. */
          readonly migrateServerOwner?: true;
          /** One trusted live policy cell captured by the Communication owner OPEN. */
          readonly communicationExpiryPolicy?: SharedArrayBuffer;
          /** Exact admitted root for same-connection scoped domain bodies; never inferred from a caller-selected database key. */
          readonly dataRoot?: string;
          /** Admitted private Storage binding; never derived from an incoming content locator. */
          readonly contentMount?: ControlProductContentMount;
          /** Transient physical proof from the client's unscoped admission gate. */
          /** Exact existing Workspace file selected by the original Core scope read. */
          readonly workspaceOpeningIdentity?: string;
          readonly workspaceAgentBootstrap?: import('./workspace-agent-bootstrap-codec.js').WorkspaceAgentBootstrap;
          readonly unscopedFile?: UnscopedOpenFile;
          readonly openingGeneration?: OpeningGeneration;
        }
      | {
          readonly operation: 'app-kernel';
          readonly input: ControlAppWire;
          readonly content: ArrayBuffer;
        }
      | {
          readonly operation: 'write';
          readonly statements: readonly ControlSqlStatement[];
          readonly workspaceRestore?: ControlWorkspaceRestorePublication;
          readonly nanoHostPeers?: NanoHostProofPeers;
          readonly stoppedNanoHostIdentity?: string;
          readonly receiptAction?: ControlWriteReceiptAction;
        }
      | { readonly operation: 'recovery-history'; readonly workspaceId: string }
      | { readonly operation: 'recovery-cleanup'; readonly input: ControlRecoveryCleanupInput }
      | { readonly operation: 'recovery-capture'; readonly input: ControlRecoveryCaptureInput }
      | {
          readonly operation: 'recovery-capture-pin';
          readonly input: ControlRecoveryCapturePinInput;
        }
      | {
          readonly operation: 'recovery-source-reactivation';
          readonly input: ControlRecoverySourceReactivationInput;
        }
      | { readonly operation: 'recovery-move-out'; readonly input: ControlRecoveryMoveOutInput }
      | { readonly operation: 'recovery-safety'; readonly input: ControlRecoverySafetyInput }
      | {
          readonly operation: 'transition';
          readonly transition:
            | Exclude<ControlAdmissionInput, { kind: 'command-receipt' | 'scheduler-work' }>
            | { readonly kind: 'command-receipt'; readonly input: ControlScalarText }
            | { readonly kind: 'scheduler-work'; readonly input: CoreSchedulerWire };
          readonly content?: ArrayBuffer;
        }
      | { readonly operation: 'products'; readonly transition: ControlProductTransition }
      | {
          readonly operation: 'item';
          readonly input: ControlItemAppend;
          readonly mcpCall?: ControlMcpItemCall;
        }
      | { readonly operation: 'event'; readonly input: ControlEventAppend }
      | { readonly operation: 'publication'; readonly input: ControlPublicationInput }
      | {
          readonly operation: 'project-cleanup';
          readonly input: ProjectWorkerBackendCleanupCommand;
        }
      | {
          readonly operation: 'observation';
          readonly input: ControlWorkObservationCommandInput;
          readonly content?: ArrayBuffer;
        }
      | {
          readonly operation: 'capability';
          readonly input: ControlCapabilityWireInput;
          readonly content?: ArrayBuffer;
        }
      | { readonly operation: 'provenance'; readonly input: ControlProvenanceInput }
      | {
          readonly operation: 'generative-presentation';
          readonly input: ControlGenerativePresentationWire;
          readonly content?: ArrayBuffer;
        }
      | {
          readonly operation: 'thread-read-membership';
          readonly input: ControlThreadReadMembershipWire;
          readonly content?: ArrayBuffer;
        }
      | {
          readonly operation: 'goal';
          readonly input: ControlGoalInput;
          readonly requireWorkspaceArchiving?: true;
        }
      | {
          readonly operation: 'worker-control-evidence';
          readonly input: ControlWorkerRejectedEvidence;
        }
      | { readonly operation: 'boot-audit'; readonly input: ControlBootAuditInput }
      | { readonly operation: 'admin-recovery'; readonly input: ControlAdminRecoveryInput }
      | { readonly operation: 'better-auth'; readonly input: ControlBetterAuthInput }
      | {
          readonly operation: 'runtime-policy-publication';
          readonly input: RuntimePolicyPublicationInput;
        }
      | {
          readonly operation: 'vault';
          readonly input: ControlVaultInput;
          readonly nanoHostPeers?: NanoHostProofPeers;
        }
      | { readonly operation: 'nanohost-transport'; readonly input: ControlNanoHostTransportInput }
      | {
          readonly operation: 'nanohost-epoch-kernel';
          readonly openingRequestId: number;
          readonly input: NanoHostEpochKernelInput;
        }
      | {
          readonly operation: 'nanohost-first-submission';
          readonly openingRequestId: number;
          readonly input: Pick<ControlNanoHostFirstSubmissionInput, 'attemptId' | 'observedAt'>;
          readonly peers: z.infer<typeof nanoHostDecisionPeers>;
        }
      | {
          readonly operation: 'nanohost-terminal-release';
          readonly openingRequestId: number;
          readonly input:
            | ControlNanoHostTerminalReleaseInput
            | ControlNanoHostAttemptAbandonmentInput
            | ControlNanoHostPreparationReleaseInput
            | ControlNanoHostUnusedPreparationReleaseInput
            | ControlNanoHostReadyBindingPreparationReleaseInput;
          readonly peers: z.infer<typeof nanoHostDecisionPeers>;
        }
      | {
          readonly operation: 'repair-kernel';
          readonly openingRequestId: number;
          readonly input: RepairWorkerInput;
        }
      | {
          readonly operation: 'server-work-kernel';
          readonly openingRequestId: number;
          readonly input: ServerWorkKernelInput;
        }
      | {
          readonly operation: 'server-work-owner';
          readonly openingRequestId: number;
          readonly mutation: ServerWorkOwnerMutation;
          readonly content?: ArrayBuffer;
        }
      | {
          readonly operation: 'nanohost-owner';
          readonly openingRequestId: number;
          readonly mutation: NanoHostOwnerMutation;
        }
      | {
          readonly operation: 'communication-kernel';
          readonly openingRequestId: number;
          readonly communicationIdentity: string;
          readonly input: CommunicationKernelInput;
        }
      | {
          readonly operation: 'communication-owner';
          readonly openingRequestId: number;
          readonly stage: CommunicationWriterCommand['stage'];
          readonly input: ControlScalarText;
          readonly content: ArrayBuffer;
        }
      | {
          readonly operation: 'journal';
          readonly input: ControlExecutionJournalInput;
          readonly nanoHostPeers?: NanoHostProofPeers;
        }
      | {
          readonly operation: 'pending';
          // A grouped decision carries only its private plan reference.
          readonly input: ControlPendingTransition | ControlPendingPlan;
          readonly requireWorkspaceArchiving?: true;
        }
      | {
          readonly operation: 'workspace-queue-input';
          readonly input: z.infer<typeof ControlWorkspaceQueueInputWireSchema>;
          readonly content: ArrayBuffer;
        }
      | {
          readonly operation: 'schema-application';
          readonly input: ControlSchemaApplicationWire;
          readonly content: ArrayBuffer;
          readonly nativeHandoffOpening?: {
            readonly identity: string;
            readonly openingRequestId: number;
            readonly lifetime: SharedArrayBuffer;
          };
        }
      | {
          readonly operation: 'material';
          readonly input: ControlMaterialWireInput;
          readonly content?: ArrayBuffer;
        }
      | { readonly operation: 'worker-storage-binding'; readonly input: ControlWorkerStorageInput }
      | {
          readonly operation: 'core-journal';
          readonly input:
            | ControlCoreJournalInput
            | ControlCoreImageResult
            | ControlCoreNanoHostResultInput
            | {
                readonly kind: '__internal-pump-native-handoff-outbox';
                readonly targetId: string;
                readonly objectId: string;
                readonly handoffKind: 'image-prepared' | 'sandbox-runtime';
              };
          readonly context?: CoreWritePerCallContext;
          readonly workspaceOwnerIdentity?: string;
        }
      | { readonly operation: 'worker-image'; readonly input: ControlWorkerImageInput }
      | { readonly operation: 'runtime-target'; readonly input: ControlRuntimeTargetInput }
      | {
          readonly operation: 'backend-session';
          readonly input: ControlBackendSessionInput;
          readonly simulatorCoreIdentity?: string;
        }
      | {
          readonly operation: 'workspace-backend-handoff';
          readonly input: ControlWorkspaceBackendHandoff;
        }
      | {
          readonly operation: 'workspace-stage-review';
          readonly input: ControlWorkspaceStageReview;
        }
      | { readonly operation: 'private-workspace'; readonly input: ControlPrivateWorkspaceInput }
      | {
          readonly operation: 'workspace-baseline';
          readonly input: ControlWorkspaceBaseline;
          readonly nanoHostPeers?: NanoHostProofPeers;
        }
      | {
          readonly operation: 'workspace-capture';
          readonly input: ControlWorkspaceCapture;
          readonly nanoHostFinalGuard?: NanoHostFinalGuard;
          readonly nanoHostPeers?: NanoHostProofPeers;
        }
      | { readonly operation: 'workspace-takeover'; readonly input: ControlWorkspaceTakeover }
      | {
          readonly operation: 'workspace-recovery-decision';
          readonly input: ControlWorkspaceRecoveryDecision;
        }
      | {
          readonly operation: 'standalone-audit';
          readonly input: ControlScalarText;
          readonly content: ArrayBuffer;
          readonly context?: CoreWritePerCallContext;
        }
      | {
          readonly operation: 'resolved-agent-setup';
          readonly input: ControlResolvedAgentSetupInput;
        }
      | {
          readonly operation: 'user-notebook-stage';
          readonly input: import('./scoped-notebook-sql-codecs.js').UserNotebookStage;
        }
      | { readonly operation: 'scoped-notebook-sql'; readonly input: ControlScopedNotebookSqlInput }
      | { readonly operation: 'workspace-apply-plan'; readonly input: ControlWorkspaceApplyPlan }
      | { readonly operation: 'automation-scanner'; readonly input: ControlAutomationScanner }
      | { readonly operation: 'security-trigger'; readonly input: ControlSecurityTrigger }
      | {
          readonly operation: 'workspace-review-finish';
          readonly input: ControlWorkspaceReviewFinish;
        }
      | {
          readonly operation: 'workspace-review-decision';
          readonly input: ControlWorkspaceReviewDecision;
        }
      | {
          readonly operation: 'local-identity';
          readonly input: ControlLocalIdentity;
        }
      | {
          readonly operation: 'bootstrap-consume';
          readonly input: ControlBootstrapConsume;
        }
      | {
          readonly operation: 'bootstrap-ensure';
          readonly input: ControlBootstrapEnsure;
        }
      | {
          readonly operation: 'access-token-lifecycle';
          readonly input: ControlAccessTokenLifecycle;
        }
      | {
          readonly operation: 'server-admin-token-default';
          readonly input: ControlServerAdminTokenDefault;
        }
      | {
          readonly operation: 'access-token-verification';
          readonly input: ControlAccessTokenVerification;
          readonly nanoHostPeer?: z.infer<typeof nanoHostCoreReadPeer>;
        }
      | { readonly operation: 'remote-mcp-audit'; readonly input: ControlRemoteMcpAudit }
      | {
          readonly operation: 'execution-attempt';
          readonly input: ControlExecutionAttemptInput;
          readonly content?: ArrayBuffer;
          readonly simulatorCoreIdentity?: string;
          readonly nanoHostRecoveryClose?: z.infer<typeof nanoHostRecoveryClose>;
        }
      | {
          readonly operation: 'worker-control-final-status';
          readonly input: ControlWorkerFinalStatusInput;
          readonly content?: ArrayBuffer;
          readonly nanoHostFinal?: z.infer<typeof nanoHostFinalStage>;
        }
      | {
          readonly operation: 'worker-control-heartbeat';
          readonly input: ControlWorkerHeartbeatInput;
          readonly content?: ArrayBuffer;
          readonly nanoHostCoreIdentity?: string;
        }
      | {
          readonly operation: 'worker-control-record';
          readonly input: ControlWorkerRecordInput;
          readonly content?: ArrayBuffer;
          readonly nanoHostInputPeer?: z.infer<typeof nanoHostCoreReadPeer>;
          readonly nanoHostCoreIdentity?: string;
        }
      | {
          readonly operation: 'harness-lifecycle';
          readonly input: ControlHarnessLifecycleInput;
          readonly nanoHostAckPeer?: z.infer<typeof nanoHostCoreReadPeer>;
        }
      | {
          readonly operation: 'recovery-target-preparation';
          readonly input: ControlRecoveryTargetPreparationInput;
        }
      | {
          readonly operation: 'recovery-target-registration';
          readonly input: ControlRecoveryTargetRegistrationInput;
        }
      | { readonly operation: 'workspace-deletion'; readonly input: ControlWorkspaceDeletionInput }
      | { readonly operation: 'core-sharing'; readonly input: ControlCoreSharing }
      | { readonly operation: 'evaluation-candidate'; readonly input: ControlEvaluationCandidate }
      | { readonly operation: 'review'; readonly input: ControlReviewCommandInput }
      | { readonly operation: 'terminal'; readonly input: ControlTerminalTransition }
      | {
          readonly operation: 'checkpoint';
          readonly truncate?: true;
          readonly requireWorkspaceArchiving?: true;
        }
      | { readonly operation: 'reclaim' | 'close' | 'recovery-seal' }
    ));

/** Transient correlation header; the command receipt remains in the owning SQL tuple. */
export type ControlWorkerRequest = ControlWorkerCommand & {
  readonly version: typeof CONTROL_WORKER_VERSION;
  readonly id: number;
};

/** Counts envelopes and complete cloned backing before copying binary payloads. */
export function controlWorkerInputBytes(
  command: ControlWorkerCommand | ControlWorkerRequest
): number {
  let binaryBytes = 0;
  const json = JSON.stringify(
    command,
    function (this: Record<string, unknown>, key, value: unknown) {
      // Read the original holder: Buffer.toJSON otherwise hides its cloned backing.
      const original = this[key];
      if (typeof original === 'bigint') return original.toString();
      if (original instanceof SharedArrayBuffer) {
        binaryBytes += original.byteLength;
        return null;
      }
      if (original instanceof ArrayBuffer || ArrayBuffer.isView(original)) {
        // Scalar/Material binary and range echo share one reservation; other backing is counted.
        if (
          command.operation !== 'material' &&
          !(
            (command.operation === 'capability' ||
              command.operation === 'observation' ||
              command.operation === 'generative-presentation' ||
              command.operation === 'app-kernel' ||
              command.operation === 'schema-application' ||
              command.operation === 'communication-owner' ||
              (command.operation === 'server-work-owner' &&
                command.mutation.kind === 'append-observation') ||
              (command.operation === 'transition' &&
                'kind' in command.transition &&
                (command.transition.kind === 'command-receipt' ||
                  command.transition.kind === 'scheduler-work')) ||
              command.operation === 'standalone-audit' ||
              command.operation === 'workspace-queue-input' ||
              command.operation === 'thread-read-membership' ||
              command.operation === 'execution-attempt' ||
              command.operation === 'worker-control-final-status' ||
              command.operation === 'worker-control-heartbeat' ||
              command.operation === 'worker-control-record') &&
            key === 'content' &&
            this === command
          )
        )
          binaryBytes +=
            original instanceof ArrayBuffer ? original.byteLength : original.buffer.byteLength;
        return null;
      }
      return value;
    }
  );
  // SUP-W1-STAGED-BOUND-1215: Externalized staged Item/Event bodies count their full real
  // payload byteLength against the single 64 MiB pending bound (inline bodies are already in JSON).
  let stagedBytes = 0;
  if (
    command.operation === 'item' &&
    'stagedItem' in command.input &&
    !(
      'representation' in command.input.stagedItem.content.reference &&
      command.input.stagedItem.content.reference.representation === 'inline'
    )
  ) {
    stagedBytes += command.input.stagedItem.content.byteLength;
  } else if (
    command.operation === 'event' &&
    'stagedEvent' in command.input &&
    !(
      'representation' in command.input.stagedEvent.content.reference &&
      command.input.stagedEvent.content.reference.representation === 'inline'
    )
  ) {
    stagedBytes += command.input.stagedEvent.content.byteLength;
  }
  return Buffer.byteLength(json) + binaryBytes + stagedBytes;
}

/** Closed failure categories; SQL text, bindings and native error messages are not returned. */
export const CONTROL_WORKER_FAILURE_CODES = [
  'invalid-request',
  'not-open',
  'busy',
  'precondition',
  'constraint',
  'sql-failed',
  'no-space',
  'unavailable',
  'commit-unknown',
  'migration_missing',
  'migration_failed',
  'migration_unsupported_core',
  'migration_unsupported_user',
  'migration_unsupported_workspace',
  'migration_unsupported_app',
  'owner-missing',
  'owner-unsupported',
  'owner-recovery-required',
  'integrity',
  'snapshot-preparation-failed',
] as const;

/** Closed native failure code, with no SQL text or bound values. */
const _assertFailureCodeMatch: (typeof CONTROL_WORKER_FAILURE_CODES)[number] extends ControlWorkerFailureCode
  ? ControlWorkerFailureCode extends (typeof CONTROL_WORKER_FAILURE_CODES)[number]
    ? true
    : never
  : never = true;
void _assertFailureCodeMatch;

/** Trusted domain refusals preserve the existing public contract; native SQL diagnostics never enter this projection. */
interface OrdinaryControlWorkerDomainRefusal {
  readonly operation:
    | 'app-kernel'
    | 'provenance'
    | 'observation'
    | 'admin-recovery'
    | 'better-auth'
    | 'nanohost-transport'
    | 'worker-storage-binding'
    | 'workspace-apply-plan'
    | 'automation-scanner'
    | 'workspace-review-decision'
    | 'workspace-review-finish'
    | 'vault'
    | 'thread-read-membership'
    | 'generative-presentation'
    | 'evaluation-candidate'
    | 'goal'
    | 'capability'
    | 'schema-application'
    | 'material'
    | 'review'
    | 'pending'
    | 'products'
    | 'transition'
    | 'item'
    | 'event'
    | 'terminal'
    | 'publication'
    | 'server-work-owner';
  readonly code: string;
  readonly message: string;
  readonly status: number;
  /** Trusted original owner class for this capability refusal. */
  readonly kind?: 'operation' | 'mcp' | 'turn' | 'pending' | 'ledger';
  readonly appDetails?: {
    readonly path?: string | undefined;
    readonly limit?: string | undefined;
    readonly maximum?: number | undefined;
    readonly expectedRevision?: number | undefined;
    readonly currentRevision?: number | undefined;
  };
}

/** Existing native refusals plus the sharing family's exact current-record projection. */
const communicationOwnerRefusalSchema = z.strictObject({
  operation: z.literal('communication-owner'),
  kind: z.enum(['attention', 'operation']),
  code: z.string().min(1).max(96),
  message: z.string().min(1).max(512),
  status: z.union([z.literal(400), z.literal(403), z.literal(404), z.literal(409), z.literal(503)]),
});

const nanoHostFirstSubmissionRefusalSchema = ControlExecutionAttemptRefusalSchema.extend({
  operation: z.literal('nanohost-first-submission'),
});

export type ControlWorkerDomainRefusal =
  | z.infer<typeof communicationOwnerRefusalSchema>
  | z.infer<typeof ControlSecurityTriggerRefusalSchema>
  | z.infer<typeof ControlPrivateWorkspaceRefusalSchema>
  | OrdinaryControlWorkerDomainRefusal
  | z.infer<typeof ControlWorkspaceBaselineRefusalSchema>
  | z.infer<typeof ControlWorkspaceCaptureRefusalSchema>
  | z.infer<typeof ControlWorkspaceTakeoverRefusalSchema>
  | z.infer<typeof ControlWorkspaceRecoveryDecisionRefusalSchema>
  | z.infer<typeof ControlResolvedAgentSetupRefusalSchema>
  | z.infer<typeof ControlWorkspaceStageReviewRefusalSchema>
  | z.infer<typeof ControlWorkspaceBackendHandoffRefusalSchema>
  | z.infer<typeof ControlSchemaApplicationRefusalSchema>
  | z.infer<typeof ControlWorkerFinalStatusRefusalSchema>
  | z.infer<typeof ControlWorkerHeartbeatRefusalSchema>
  | z.infer<typeof ControlWorkerRecordRefusalSchema>
  | z.infer<typeof ControlExecutionAttemptRefusalSchema>
  | z.infer<typeof nanoHostFirstSubmissionRefusalSchema>
  | z.infer<typeof ControlCoreJournalRefusalSchema>
  | z.infer<typeof ControlWorkerImageRefusalSchema>
  | z.infer<typeof ControlRuntimeTargetRefusalSchema>
  | z.infer<typeof NanoHostOwnerRefusalSchema>
  | z.infer<typeof ControlBackendSessionRefusalSchema>
  | z.infer<typeof ControlHarnessLifecycleRefusalSchema>
  | z.infer<typeof ControlRecoveryTargetRegistrationRefusalSchema>
  | z.infer<typeof ControlRecoverySourceReactivationRefusalSchema>
  | ControlCoreSharingRefusal
  | CoreSchedulerRefusal;

/** Safe current impact only; native exception diagnostics and input facts never leave the owner. */
export const ControlSchemaApplicationRefusalSchema = z
  .object({
    operation: z.literal('schema-application'),
    code: z.enum([
      'invalid_request',
      'conflict',
      'review_required',
      'recovery_required',
      'idempotency_key_conflict',
      'workspace_access_denied',
      'schema_readset_changed',
      'operation_storage_unavailable',
    ]),
    message: z.enum([
      'Schema application invalid request.',
      'Schema application conflict.',
      'Schema application review required.',
      'Schema application recovery required.',
      'Schema application idempotency key conflict.',
      'Schema application workspace access denied.',
      'Schema application schema readset changed.',
      'Schema application operation storage unavailable.',
    ]),
    status: z.union([z.literal(400), z.literal(403), z.literal(409), z.literal(503)]),
    details: z
      .union([
        z
          .object({
            baseSchemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
            currentSchemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
          })
          .strict(),
        z
          .object({
            reviewedReport: PreviewKnowledgeSchemaResponseSchema,
            actualReport: PreviewKnowledgeSchemaResponseSchema,
          })
          .strict(),
      ])
      .optional(),
  })
  .strict();

/**
 * Worker reply. Success for writes follows the outer FULL-durability COMMIT.
 *
 * Worker loss, missing replies and commit-unknown are not proof of non-commit. Inspect the original command receipt under its identity/fingerprint; this transport neither retries nor supplies another durable queue or recovery owner.
 */
export type ControlWorkerReply = {
  readonly version: typeof CONTROL_WORKER_VERSION;
  readonly id: number;
} & (
  | {
      readonly status: 'ok';
      readonly operation: 'shutdown-readers';
      readonly vaultUsers: readonly [identity: string, path: string][];
    }
  | {
      readonly status: 'ok';
      readonly operation: 'open';
      readonly priorReceiptHistory?: boolean | undefined;
    }
  | {
      readonly status: 'ok';
      readonly operation:
        | 'close'
        | 'shutdown'
        | 'boot-audit'
        | 'worker-control-evidence'
        | 'products'
        | 'publication'
        | 'recovery-cleanup'
        | 'recovery-capture'
        | 'recovery-capture-pin'
        | 'recovery-move-out';
    }
  | {
      readonly status: 'ok';
      readonly operation: 'recovery-safety';
      readonly result: ControlRecoverySafetyResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'nanohost-epoch-kernel';
      readonly result: NanoHostEpochKernelReply;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'nanohost-first-submission';
      readonly result: ControlNanoHostFirstSubmissionResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'nanohost-terminal-release';
      readonly result: StorageDecision<ExecutionStepRef>;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'repair-kernel';
      readonly result: RepairWorkerReply;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'server-work-kernel';
      readonly result: ServerWorkKernelReply;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'server-work-owner';
      readonly result: ServerWorkOwnerMutationResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'nanohost-owner';
      readonly result: NanoHostOwnerMutationResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'communication-kernel';
      readonly result: CommunicationKernelReply;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'communication-owner';
      readonly result: CommunicationWriterReply;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'nanohost-transport';
      readonly result: ControlNanoHostTransportResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'runtime-policy-publication';
      readonly result: RuntimePolicyPublicationResult;
    }
  | { readonly status: 'ok'; readonly operation: 'vault'; readonly result: ControlVaultResult }
  | { readonly status: 'ok'; readonly operation: 'admin-recovery'; readonly auditEventId: string }
  | {
      readonly status: 'ok';
      readonly operation: 'better-auth';
      readonly result: ControlBetterAuthResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'app-kernel';
      readonly result: ControlAppResult;
      readonly identity?: string;
    }
  | { readonly status: 'ok'; readonly operation: 'recovery-history'; readonly done: boolean }
  | { readonly status: 'ok'; readonly operation: 'recovery-seal'; readonly digest: string | null }
  | {
      readonly status: 'ok';
      readonly operation: 'provenance';
      readonly result: z.infer<typeof ControlProvenanceResultSchema>;
    }
  | { readonly status: 'ok'; readonly operation: 'thread-read-membership' }
  | {
      readonly status: 'ok';
      readonly operation: 'evaluation-candidate';
      readonly result: import('@openkit/app-api-schemas').CandidateSetRecord;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'core-sharing';
      readonly result: ControlCoreSharingResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'workspace-backend-handoff';
      readonly result: ControlWorkspaceBackendHandoffResult;
    }
  | { readonly status: 'ok'; readonly operation: 'standalone-audit'; readonly result: null }
  | { readonly status: 'ok'; readonly operation: 'workspace-queue-input'; readonly result: null }
  | {
      readonly status: 'ok';
      readonly operation: 'resolved-agent-setup';
      readonly result: ControlResolvedAgentSetupResult;
    }
  | { readonly status: 'ok'; readonly operation: 'user-notebook-stage'; readonly result: null }
  | { readonly status: 'ok'; readonly operation: 'scoped-notebook-sql'; readonly result: null }
  | { readonly status: 'ok'; readonly operation: 'workspace-stage-review'; readonly result: null }
  | {
      readonly status: 'ok';
      readonly operation: 'private-workspace';
      readonly result: string | null;
    }
  | { readonly status: 'ok'; readonly operation: 'workspace-baseline'; readonly result: null }
  | {
      readonly status: 'ok';
      readonly operation: 'workspace-capture';
      readonly result: ControlWorkspaceCaptureResult;
    }
  | { readonly status: 'ok'; readonly operation: 'workspace-takeover'; readonly result: boolean }
  | {
      readonly status: 'ok';
      readonly operation: 'workspace-recovery-decision';
      readonly result: z.infer<typeof ControlWorkspaceRecoveryDecisionResultSchema>;
    }
  | { readonly status: 'ok'; readonly operation: 'workspace-review-finish'; readonly result: null }
  | {
      readonly status: 'ok';
      readonly operation: 'workspace-review-decision';
      readonly result: import('@openkit/app-api-schemas').WorkspaceSyncReviewItem;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'workspace-apply-plan';
      readonly result: ControlWorkspaceApplyPlan;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'automation-scanner';
      readonly result: ControlAutomationScannerResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'security-trigger';
      readonly result: ControlSecurityTriggerResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'worker-storage-binding';
      readonly result: import('../runtime/worker-storage-binding-records.js').WorkerStorageBinding;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'harness-lifecycle';
      readonly result: ControlHarnessLifecycleResult;
      readonly idleAcknowledgedAt?: string;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'execution-attempt';
      readonly result: ControlExecutionAttemptResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'recovery-source-reactivation';
      readonly result: null;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'recovery-target-preparation';
      readonly result: null;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'recovery-target-registration';
      readonly result: WorkspaceRecoveryCliReport;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'workspace-deletion';
      readonly result: ControlWorkspaceDeletionResult;
    }
  | { readonly status: 'ok'; readonly operation: 'core-journal'; readonly result: string | null }
  | { readonly status: 'ok'; readonly operation: 'worker-image'; readonly result: null }
  | {
      readonly status: 'ok';
      readonly operation: 'local-identity';
      readonly result: string;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'bootstrap-consume';
      readonly result: ControlBootstrapConsumeResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'bootstrap-ensure';
      readonly result: ControlBootstrapEnsureResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'access-token-lifecycle';
      readonly result: ControlAccessTokenLifecycleResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'server-admin-token-default';
      readonly result: boolean;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'access-token-verification';
      readonly result: ControlAccessTokenVerificationResult;
    }
  | { readonly status: 'ok'; readonly operation: 'remote-mcp-audit'; readonly result: null }
  | {
      readonly status: 'ok';
      readonly operation: 'runtime-target';
      readonly result: ControlRuntimeTargetResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'backend-session';
      readonly result: ControlBackendSessionResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'worker-control-final-status';
      readonly result: ControlWorkerFinalStatusResult | z.infer<typeof nanoHostFinalCoreResult>;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'worker-control-heartbeat';
      readonly result: ControlWorkerHeartbeatResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'worker-control-record';
      readonly result: ControlWorkerRecordResult;
    }
  | { readonly status: 'ok'; readonly operation: 'journal'; readonly resultJson: string }
  | {
      readonly status: 'ok';
      readonly operation: 'generative-presentation';
      readonly presentationId: string;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'item';
      readonly result: Extract<ControlItemAppend, { item: unknown }>['item'];
    }
  | {
      readonly status: 'ok';
      readonly operation: 'event';
      readonly result: ControlEventAppendResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'pending';
      readonly result: ControlPendingCommandResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'write';
      readonly results: readonly ControlSqlResult[];
    }
  | {
      readonly status: 'ok';
      readonly operation: 'transition';
      readonly result:
        | ControlAdmissionResult
        | ControlKnowledgeAdmissionResult
        | CoreSchedulerResult
        | null;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'project-cleanup';
      readonly result: WorkerBackendCleanupProjectionResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'observation';
      readonly result: ControlWorkObservationResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'capability';
      readonly result: ControlCapabilityCommandResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'goal';
      readonly result: ControlGoalCommandResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'schema-application';
      readonly result: ApplyKnowledgeSchemaResponse;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'material';
      readonly result: ControlMaterialCommandResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'review';
      readonly result: ControlReviewCommandResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'terminal';
      readonly result: ControlTerminalResult;
    }
  | {
      readonly status: 'ok';
      readonly operation: 'checkpoint';
      readonly pressure: {
        readonly busy: number;
        readonly log: number;
        readonly checkpointed: number;
        readonly walBytes: number;
        readonly walAgeMs: number;
      };
    }
  | { readonly status: 'ok'; readonly operation: 'reclaim'; readonly complete: boolean }
  | {
      readonly status: 'error';
      readonly code: ControlWorkerFailureCode;
      readonly commit: 'not-committed' | 'unknown';
      readonly domain?: ControlWorkerDomainRefusal;
    }
);

/** Checks cloneable SQLite values without accepting non-finite or executable content. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Checks a materialized result; no iterator or callback may cross the boundary. */
/** Runtime operation names for the private worker envelope. */
const controlWorkerOperations = {
  'access-token-lifecycle': true,
  'access-token-verification': true,
  'admin-recovery': true,
  'app-kernel': true,
  'automation-scanner': true,
  'backend-session': true,
  'better-auth': true,
  'boot-audit': true,
  'bootstrap-consume': true,
  'bootstrap-ensure': true,
  capability: true,
  checkpoint: true,
  close: true,
  'communication-kernel': true,
  'communication-owner': true,
  'core-journal': true,
  'core-sharing': true,
  'evaluation-candidate': true,
  event: true,
  'execution-attempt': true,
  'generative-presentation': true,
  goal: true,
  'harness-lifecycle': true,
  item: true,
  journal: true,
  'local-identity': true,
  material: true,
  'nanohost-epoch-kernel': true,
  'nanohost-first-submission': true,
  'nanohost-owner': true,
  'nanohost-terminal-release': true,
  'nanohost-transport': true,
  observation: true,
  open: true,
  pending: true,
  'private-workspace': true,
  products: true,
  'project-cleanup': true,
  provenance: true,
  publication: true,
  reclaim: true,
  'recovery-capture': true,
  'recovery-capture-pin': true,
  'recovery-cleanup': true,
  'recovery-history': true,
  'recovery-move-out': true,
  'recovery-safety': true,
  'recovery-seal': true,
  'recovery-source-reactivation': true,
  'recovery-target-preparation': true,
  'recovery-target-registration': true,
  'remote-mcp-audit': true,
  'repair-kernel': true,
  'resolved-agent-setup': true,
  review: true,
  'runtime-policy-publication': true,
  'runtime-target': true,
  'schema-application': true,
  'scoped-notebook-sql': true,
  'user-notebook-stage': true,
  'security-trigger': true,
  'server-admin-token-default': true,
  'server-work-kernel': true,
  'server-work-owner': true,
  'shutdown-readers': true,
  shutdown: true,
  'standalone-audit': true,
  terminal: true,
  'thread-read-membership': true,
  transition: true,
  vault: true,
  'worker-control-evidence': true,
  'worker-control-final-status': true,
  'worker-control-heartbeat': true,
  'worker-control-record': true,
  'worker-image': true,
  'worker-storage-binding': true,
  'workspace-apply-plan': true,
  'workspace-backend-handoff': true,
  'workspace-baseline': true,
  'workspace-capture': true,
  'workspace-deletion': true,
  'workspace-queue-input': true,
  'workspace-recovery-decision': true,
  'workspace-review-decision': true,
  'workspace-review-finish': true,
  'workspace-stage-review': true,
  'workspace-takeover': true,
  write: true,
} satisfies Record<ControlWorkerCommand['operation'], true>;

function isWorkerOperation(value: unknown): value is ControlWorkerCommand['operation'] {
  return typeof value === 'string' && Object.hasOwn(controlWorkerOperations, value);
}

function hasWorkerHeader(value: Record<string, unknown>): boolean {
  return (
    value.version === CONTROL_WORKER_VERSION &&
    Number.isSafeInteger(value.id) &&
    (value.id as number) >= 0
  );
}

function isVaultUserHomes(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 2 &&
        typeof row[0] === 'string' &&
        /^\d+:\d+$/.test(row[0]) &&
        typeof row[1] === 'string' &&
        isAbsolute(row[1])
    )
  );
}

/** Checks the reply envelope. The client correlates the original host, id and operation. */
export function isControlWorkerReply(value: unknown): value is ControlWorkerReply {
  if (!isRecord(value) || !hasWorkerHeader(value)) return false;
  if (value.status === 'ok')
    return (
      isWorkerOperation(value.operation) &&
      (value.operation !== 'shutdown-readers' || isVaultUserHomes(value.vaultUsers))
    );
  return (
    value.status === 'error' &&
    CONTROL_WORKER_FAILURE_CODES.some((code) => code === value.code) &&
    (value.commit === 'not-committed' || value.commit === 'unknown') &&
    (value.domain === undefined ||
      (value.code === 'precondition' &&
        value.commit === 'not-committed' &&
        isRecord(value.domain) &&
        isWorkerOperation(value.domain.operation)))
  );
}

/** Removes quoted data/identifiers and comments only for the narrow SQL admission checks. */
function sqlCode(sql: string): string {
  // SQLite ends -- comments only at LF; a CR and any quotes after it are still comment data.
  return sql.replace(
    /--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/g,
    ' '
  );
}

/** Core-owned facts for the Scheduler and Audit portion of one W1 write. */
export interface ControlWorkspaceRestorePublication {
  readonly workspaceId: z.infer<typeof WorkspaceIdSchema>;
  readonly requestId: z.infer<typeof RequestIdSchema>;
  readonly ownerId: z.infer<typeof UserIdSchema>;
  readonly actorId: z.infer<typeof UserIdSchema> | null;
  readonly revision: number;
  readonly generation: number | null;
  readonly command: string;
  readonly inputHash: string;
  readonly result: string;
  readonly at: string;
  readonly expiresAt?: string;
  readonly activeTargetMemberIds?: readonly z.infer<typeof UserIdSchema>[];
}

/** Raw SQL may not take over the writer's transaction or alter connection admission. */
function isLocalSql(value: unknown): boolean {
  if (!isRecord(value) || typeof value.sql !== 'string') return false;
  const sql = sqlCode(value.sql);
  return (
    /^(SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|EXPLAIN|VALUES)\b/i.test(
      sql.trimStart()
    ) && !/\bROLLBACK\b/i.test(sql)
  );
}

/** Reads only an ordinary, fixed, attached ArrayBuffer; native getters reject forged or shared backing. */
function controlMaterialArrayBufferByteLength(value: unknown): number | undefined {
  try {
    if (!(value instanceof ArrayBuffer)) return undefined;
    const prototype = ArrayBuffer.prototype;
    const byteLength = Object.getOwnPropertyDescriptor(prototype, 'byteLength')!.get!.call(
      value
    ) as number;
    if (
      Object.getOwnPropertyDescriptor(prototype, 'resizable')?.get?.call(value) ||
      Object.getOwnPropertyDescriptor(prototype, 'detached')?.get?.call(value)
    )
      return undefined;
    return byteLength;
  } catch {
    return undefined;
  }
}

/** Bounds contiguous binary fields and reserves the UTF-8 text echoed by range replies until settlement. */
export function controlMaterialTransferSize(
  input: ControlMaterialWireInput
): { byteLength: number; replyByteLength: number } | undefined {
  let byteLength = 0;
  const spans =
    input.mode === 'save'
      ? [input.input.content]
      : input.mode === 'range-correct'
        ? [input.input.target.originalText, input.input.replacementText]
        : input.mode === 'range-judgement'
          ? [input.input.target.originalText]
          : [];
  for (const span of spans) {
    if (span.offset !== byteLength || !Number.isSafeInteger(byteLength + span.byteLength))
      return undefined;
    byteLength += span.byteLength;
  }
  return {
    byteLength,
    replyByteLength:
      input.mode === 'range-correct' || input.mode === 'range-judgement' ? byteLength : 0,
  };
}

/** Charges exact transferred WorkBody bytes within the existing per-database binary budget. */
export function controlWorkObservationTransferSize(
  input: ControlWorkObservationCommandInput
): number | undefined {
  if (input === null || typeof input !== 'object') return undefined;
  if ('chunk' in input)
    return ControlWorkObservationChunkInputSchema.safeParse(input).success
      ? input.chunk.byteLength
      : undefined;
  if (!ControlWorkObservationInputSchema.safeParse(input).success) return undefined;
  const bytes = input.publishBodies ? input.bodies.reduce((sum, body) => sum + body.bytes, 0) : 0;
  return Number.isSafeInteger(bytes) && bytes <= CONTROL_WORKER_LIMITS.materialPendingBytes
    ? bytes
    : undefined;
}

/** Keep the original inline metadata bounds separate from complete backing reservations. */
const boundedInputOperations = new Set<ControlWorkerCommand['operation']>([
  'access-token-lifecycle',
  'access-token-verification',
  'admin-recovery',
  'automation-scanner',
  'backend-session',
  'boot-audit',
  'bootstrap-consume',
  'bootstrap-ensure',
  'capability',
  'communication-kernel',
  'core-journal',
  'core-sharing',
  'evaluation-candidate',
  'execution-attempt',
  'harness-lifecycle',
  'journal',
  'local-identity',
  'material',
  'nanohost-epoch-kernel',
  'nanohost-first-submission',
  'observation',
  'private-workspace',
  'project-cleanup',
  'provenance',
  'recovery-capture',
  'recovery-capture-pin',
  'recovery-cleanup',
  'recovery-move-out',
  'recovery-safety',
  'recovery-source-reactivation',
  'recovery-target-preparation',
  'recovery-target-registration',
  'remote-mcp-audit',
  'repair-kernel',
  'resolved-agent-setup',
  'runtime-target',
  'scoped-notebook-sql',
  'user-notebook-stage',
  'security-trigger',
  'server-admin-token-default',
  'server-work-kernel',
  'worker-control-evidence',
  'worker-image',
  'worker-storage-binding',
  'workspace-backend-handoff',
  'workspace-baseline',
  'workspace-capture',
  'workspace-deletion',
  'workspace-recovery-decision',
  'workspace-stage-review',
  'workspace-takeover',
]);

function withinWorkerByteLimits(request: ControlWorkerRequest): boolean {
  const max = CONTROL_PRODUCT_LIMITS.payloadBytes;
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');
  if (controlWorkerInputBytes(request) > CONTROL_WORKER_LIMITS.pendingBytes) return false;
  if (
    'content' in request &&
    request.content !== undefined &&
    (controlMaterialArrayBufferByteLength(request.content) ?? Infinity) >
      CONTROL_WORKER_LIMITS.materialPendingBytes
  )
    return false;
  switch (request.operation) {
    case 'products':
      return controlProductMetadataJson(request.transition).length <= 2 * max;
    case 'transition':
      if ('products' in request.transition)
        return controlProductMetadataJson(request.transition).length <= 2 * max;
      if (
        !('kind' in request.transition) ||
        request.transition.kind === 'command-receipt' ||
        request.transition.kind === 'scheduler-work'
      )
        return true;
      return bytes(request.transition.input) <= max;
    case 'item':
      return bytes(request.mcpCall) <= max;
    case 'terminal':
    case 'publication':
    case 'pending':
    case 'goal':
    case 'review':
      return (
        Buffer.byteLength(controlProductMetadataJson(request.input as ControlTerminalTransition)) <=
        max
      );
    case 'vault': {
      if (request.input.kind === 'receipt-create' && request.input.record.workerAuthority) {
        // Session authority has no per-record limit (#613), but counts against the full envelope.
        const { workerAuthority: _workerAuthority, ...record } = request.input.record;
        return bytes({ kind: request.input.kind, record }) <= max;
      }
      return bytes(request.input) <= max;
    }
    case 'journal': {
      if (request.input.kind === 'aep-snapshot-record') {
        // AEP build packages can exceed payloadBytes while remaining bounded by pendingBytes.
        const { environmentPackage: _environmentPackage, ...metadata } = request.input;
        return bytes(metadata) <= max;
      }
      return bytes(request.input) <= max;
    }
    case 'server-work-owner': {
      if (request.mutation.kind === 'stage') {
        const { payload, ...metadata } = request.mutation;
        return Buffer.byteLength(payload) <= max && bytes(metadata) <= max;
      }
      return bytes(request.mutation) <= max;
    }
    default:
      return (
        !boundedInputOperations.has(request.operation) ||
        ('input' in request && bytes(request.input) <= max)
      );
  }
}

/** Selects exactly one physical opening route before the worker can touch a file. */
export function openTargetIsSupported(
  request: Extract<ControlWorkerRequest, { operation: 'open' }>
): boolean {
  const { dataRoot, path, serverOwner, productOwner, physicalScope, initialize, contentMount } =
    request;
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    typeof request.create !== 'boolean' ||
    (dataRoot !== undefined && (typeof dataRoot !== 'string' || !isAbsolute(dataRoot))) ||
    (request.unscopedFile !== undefined && dataRoot !== undefined) ||
    (initialize !== undefined && !['core', 'user', 'workspace'].includes(initialize))
  )
    return false;
  if (
    request.workspaceOpeningIdentity !== undefined &&
    (request.create || initialize !== 'workspace' || productOwner?.kind !== 'workspace')
  )
    return false;
  if (
    request.migrateServerOwner !== undefined &&
    (request.migrateServerOwner !== true || !serverOwner || request.create)
  )
    return false;
  if (productOwner && productOwner.kind !== 'server' && productOwner.kind !== 'workspace')
    return false;
  const bootstrap = request.workspaceAgentBootstrap;
  if (
    bootstrap !== undefined &&
    (request.create ||
      initialize !== 'workspace' ||
      !dataRoot ||
      productOwner?.kind !== 'workspace' ||
      serverOwner !== undefined ||
      physicalScope !== undefined ||
      bootstrap.workspaceId !== productOwner.workspaceId ||
      !WorkspaceAgentBootstrapSchema.safeParse(bootstrap).success ||
      !isWorkspaceAgentBootstrapRoot(dataRoot, bootstrap))
  )
    return false;
  if (contentMount && (typeof contentMount.root !== 'string' || !isAbsolute(contentMount.root)))
    return false;
  if (
    request.communicationExpiryPolicy !== undefined &&
    (serverOwner?.owner !== 'communication' ||
      !(request.communicationExpiryPolicy instanceof SharedArrayBuffer) ||
      request.communicationExpiryPolicy.byteLength !== BigInt64Array.BYTES_PER_ELEMENT)
  )
    return false;
  if (serverOwner !== undefined) {
    const owner: unknown = serverOwner?.owner;
    return (
      typeof owner === 'string' &&
      owner !== 'discord' &&
      Object.hasOwn(SPLIT_STORAGE_JOURNALS, owner) &&
      dataRoot !== undefined &&
      productOwner === undefined &&
      initialize === undefined &&
      physicalScope === undefined &&
      contentMount === undefined
    );
  }
  return (
    physicalScope === undefined ||
    (physicalScope !== null &&
      dataRoot !== undefined &&
      productOwner === undefined &&
      initialize === undefined &&
      contentMount === undefined)
  );
}

/** Admits the private worker envelope, byte bounds and transport-specific restrictions. */
export function isControlWorkerRequest(
  value: unknown,
  allowNanoHostResult = false
): value is ControlWorkerRequest {
  if (!isRecord(value) || !hasWorkerHeader(value) || !isWorkerOperation(value.operation))
    return false;
  if (
    value.operation !== 'shutdown-readers' &&
    value.operation !== 'shutdown' &&
    (typeof value.database !== 'string' || value.database.length === 0)
  )
    return false;
  if (
    value.operation === 'shutdown' &&
    value.coldUsers !== undefined &&
    !isVaultUserHomes(value.coldUsers)
  )
    return false;
  const nanoHostResult = value.operation === 'core-journal' && isNanoHostResultInput(value.input);
  if (nanoHostResult !== allowNanoHostResult) return false;
  // These owner codecs are the only shape checks before the native handlers use the tuple.
  if (
    value.operation === 'worker-control-evidence' &&
    !ControlWorkerRejectedEvidenceSchema.safeParse(value.input).success
  )
    return false;
  if (
    (value.operation === 'harness-lifecycle' &&
      !ControlHarnessLifecycleInputSchema.safeParse(value.input).success) ||
    (value.operation === 'nanohost-owner' &&
      isRecord(value.mutation) &&
      value.mutation.kind === 'harness-lifecycle' &&
      !ControlHarnessLifecycleInputSchema.safeParse(value.mutation.input).success)
  )
    return false;
  if (
    value.operation === 'write' &&
    (!Array.isArray(value.statements) ||
      (value.statements.length === 0 && !value.receiptAction) ||
      !value.statements.every(isLocalSql))
  )
    return false;
  try {
    return withinWorkerByteLimits(value as ControlWorkerRequest);
  } catch {
    return false;
  }
}

/** Private v101 worker lifecycle barrier request envelope (W3, D1-W3, A5, W12). */
export interface CoreWriteWireBarrierMessage {
  readonly kind: 'core-write-barrier';
  readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
  readonly hostIncarnation: string;
  readonly barrier: WorkerBarrierEntry;
}

/** Private v101 worker lifecycle barrier reply envelope (W3, D1-W3, A5, W12). */
export interface CoreWriteWireBarrierReplyMessage {
  readonly kind: 'core-write-barrier-reply';
  readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
  readonly hostIncarnation: string;
  readonly reply: WorkerBarrierReply;
}

/** Private v101 bidirectional original-slot continuation envelope bypassing parked FIFO barriers (W2, A3). */
export interface CoreWriteOriginalSlotWireMessage {
  readonly kind: 'core-write-original-slot';
  readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
  readonly hostIncarnation: string;
  readonly message: OriginalSlotMessage;
}

/** Private read-only query for the Core write worker's in-memory Host untracked census (01:46Z T25). */
export interface CoreWriteWireHostCensusQueryMessage {
  readonly kind: 'core-write-host-census-query';
  readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
  readonly queryId: number;
  readonly database: string;
  readonly targetId: string;
}

/** Private control message synchronizing Ready-issued active connections to host-0 worker (K5 / A06). */
export interface CoreWriteWireActiveConnectionMessage {
  readonly kind: 'core-write-active-connection';
  readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
  readonly action: 'register' | 'revoke';
  readonly dataRoot?: string | undefined;
  readonly binding?: HostTenureBinding | undefined;
  readonly connectionId?: string | undefined;
}

/** Private read-only reply carrying the Core write worker's in-memory Host untracked census (01:46Z T25). */
export interface CoreWriteWireHostCensusReplyMessage {
  readonly kind: 'core-write-host-census-reply';
  readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
  readonly queryId: number;
  readonly census: {
    readonly targetId: string;
    readonly lastSync: StoredHostDesiredSyncCoordinates;
    readonly untrackedObjects: readonly HostObjectStatus[];
  } | null;
}

/** Private v101 test-only worker seam control frames (C0 R1/R2); dormant unless explicitly armed. */
export type CoreWriteTestSeamControlMessage =
  | {
      readonly kind: 'core-write-test-seam';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly action: 'arm-pause';
      readonly handleId: string;
      readonly cutpoint: WorkerPauseCutpoint;
      readonly target?: WorkerSeamTarget | undefined;
      /** 4-byte Int32Array SharedArrayBuffer initialized to 0; worker waits via Atomics.wait and Main releases via store(1)+notify. */
      readonly gateBuffer: SharedArrayBuffer;
    }
  | {
      readonly kind: 'core-write-test-seam';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly action: 'disarm-pause';
      readonly handleId: string;
    }
  | {
      readonly kind: 'core-write-test-seam';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly action: 'arm-kill-after-commit';
      readonly handleId: string;
      readonly target: WorkerSeamTarget;
    }
  | {
      readonly kind: 'core-write-test-seam';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly action: 'disarm-kill-after-commit';
      readonly handleId: string;
    }
  | {
      readonly kind: 'core-write-test-seam';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly action: 'arm-drop-reply';
      readonly handleId: string;
      readonly target: WorkerSeamTarget;
    }
  | {
      readonly kind: 'core-write-test-seam';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly action: 'disarm-drop-reply';
      readonly handleId: string;
    }
  | {
      readonly kind: 'core-write-test-seam';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly action: 'deliver-late-reply';
      readonly handleId: string;
    };

/** Private v101 worker-to-Main test seam observation event frames (C0 R1/R2). */
export type CoreWriteTestSeamEventMessage =
  | {
      readonly kind: 'core-write-test-seam-event';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly event: 'pause-reached';
      readonly handleId: string;
      readonly observation: WorkerPauseObservation;
    }
  | {
      readonly kind: 'core-write-test-seam-event';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly event: 'kill-fired';
      readonly handleId: string;
      readonly observation: PostCommitKillObservation;
    }
  | {
      readonly kind: 'core-write-test-seam-event';
      readonly protocolVersion: typeof CONTROL_WORKER_VERSION;
      readonly event: 'reply-dropped';
      readonly handleId: string;
      readonly observation: LostReplyLiveWorkerObservation;
    };

const VALID_BARRIER_KINDS: ReadonlySet<string> = new Set<WorkerBarrierKind>(['open']);

const VALID_PAUSE_CUTPOINTS: ReadonlySet<string> = new Set<WorkerPauseCutpoint>([
  'before-dequeue',
  'after-lock-before-handler',
  'before-withdraw-decision',
  'before-deciding-cas',
  'after-deciding-before-commit',
  'after-tenant-commit-before-outer-commit',
  'after-file-replace-before-commit',
  'after-commit-before-reply',
]);

function isValidStagePlan(plan: unknown): plan is MultiStageDecisionPlan {
  if (!isRecord(plan) || !types.isSharedArrayBuffer(plan.buffer) || !Array.isArray(plan.stages)) {
    return false;
  }
  if (
    plan.stages.length === 0 ||
    plan.buffer.byteLength < plan.stages.length * DECISION_CELL_BYTES
  ) {
    return false;
  }
  return plan.stages.every(
    (entry) =>
      isRecord(entry) &&
      typeof entry.stage === 'string' &&
      isRecord(entry.cell) &&
      types.isSharedArrayBuffer(entry.cell.buffer) &&
      entry.cell.buffer === plan.buffer &&
      typeof entry.cell.index === 'number' &&
      Number.isSafeInteger(entry.cell.index) &&
      entry.cell.index >= 0 &&
      (entry.cell.index + 1) * DECISION_CELL_BYTES <= entry.cell.buffer.byteLength &&
      typeof entry.cell.generation === 'bigint' &&
      entry.cell.generation > 0n &&
      entry.cell.generation <= MAX_DECISION_GENERATION
  );
}

/**
 * Validates a v101 `CoreWriteWireCommandEnvelope` including protocol version, port class,
 * decision cell / multi-stage plan bounds, and the inner `ControlWorkerCommand` payload (W1, A2, W12).
 */
export function isCoreWriteWireCommandRequest(
  value: unknown,
  allowNanoHostResult = false
): value is CoreWriteWireCommandEnvelope {
  if (!isCoreWriteWireCommandEnvelope(value)) return false;
  if (value.protocolVersion !== CONTROL_WORKER_VERSION) return false;
  if (value.portKind !== (allowNanoHostResult ? 'nanohost-result' : 'ordinary')) return false;
  if ((value.decisionCell.index + 1) * DECISION_CELL_BYTES > value.decisionCell.buffer.byteLength) {
    return false;
  }
  if (value.stagePlan !== null && !isValidStagePlan(value.stagePlan)) return false;
  const innerAsLegacy = {
    ...value.command,
    version: CONTROL_WORKER_VERSION,
    id: value.id,
  };
  return isControlWorkerRequest(innerAsLegacy, allowNanoHostResult);
}

/** Validates a v101 `CoreWriteWireBarrierMessage` from Main (W3, A5, W12). */
export function isCoreWriteWireBarrierMessage(
  value: unknown
): value is CoreWriteWireBarrierMessage {
  if (!isRecord(value)) return false;
  if (
    value.kind !== 'core-write-barrier' ||
    value.protocolVersion !== CONTROL_WORKER_VERSION ||
    typeof value.hostIncarnation !== 'string' ||
    value.hostIncarnation.length === 0 ||
    !isRecord(value.barrier)
  ) {
    return false;
  }
  const barrier = value.barrier;
  if (
    barrier.commandClass !== 'lifecycle-barrier' ||
    typeof barrier.barrierKind !== 'string' ||
    !VALID_BARRIER_KINDS.has(barrier.barrierKind) ||
    typeof barrier.barrierId !== 'string' ||
    barrier.barrierId.length === 0 ||
    typeof barrier.databaseKey !== 'string' ||
    barrier.databaseKey.length === 0 ||
    typeof barrier.openingGeneration !== 'number' ||
    !Number.isSafeInteger(barrier.openingGeneration) ||
    barrier.openingGeneration < 0 ||
    !isRecord(barrier.crossPortOrder) ||
    typeof barrier.crossPortOrder.barrierEpoch !== 'number' ||
    !Number.isSafeInteger(barrier.crossPortOrder.barrierEpoch) ||
    barrier.crossPortOrder.barrierEpoch < 0 ||
    !isRecord(barrier.deadline) ||
    typeof barrier.deadline.deadlineMs !== 'number' ||
    !Number.isFinite(barrier.deadline.deadlineMs) ||
    typeof barrier.deadline.originBudgetMs !== 'number' ||
    !Number.isFinite(barrier.deadline.originBudgetMs) ||
    barrier.deadline.originBudgetMs < 0 ||
    !isRecord(barrier.decisionCell) ||
    !types.isSharedArrayBuffer(barrier.decisionCell.buffer) ||
    typeof barrier.decisionCell.index !== 'number' ||
    !Number.isSafeInteger(barrier.decisionCell.index) ||
    barrier.decisionCell.index < 0 ||
    (barrier.decisionCell.index + 1) * DECISION_CELL_BYTES >
      barrier.decisionCell.buffer.byteLength ||
    typeof barrier.decisionCell.generation !== 'bigint' ||
    barrier.decisionCell.generation <= 0n ||
    barrier.decisionCell.generation > MAX_DECISION_GENERATION
  ) {
    return false;
  }
  return true;
}

/** Validates a v101 `CoreWriteOriginalSlotWireMessage` (forecast / decision / return) (W2, A3). */
export function isCoreWriteOriginalSlotWireMessage(
  value: unknown
): value is CoreWriteOriginalSlotWireMessage {
  if (!isRecord(value)) return false;
  if (
    value.kind !== 'core-write-original-slot' ||
    value.protocolVersion !== CONTROL_WORKER_VERSION ||
    typeof value.hostIncarnation !== 'string' ||
    value.hostIncarnation.length === 0 ||
    !isRecord(value.message)
  ) {
    return false;
  }
  const msg = value.message;
  if (
    typeof msg.id !== 'number' ||
    !Number.isSafeInteger(msg.id) ||
    msg.id < 0 ||
    typeof msg.database !== 'string' ||
    msg.database.length === 0
  ) {
    return false;
  }
  if (msg.slotKind === 'forecast') {
    return Array.isArray(msg.files);
  }
  if (msg.slotKind === 'forecast-decision') {
    return (
      msg.decision === 'admitted' ||
      msg.decision === 'no-space' ||
      msg.decision === 'unavailable' ||
      msg.decision === 'precondition'
    );
  }
  if (msg.slotKind === 'return') {
    return (
      typeof msg.returnedBytes === 'number' &&
      Number.isFinite(msg.returnedBytes) &&
      msg.returnedBytes >= 0 &&
      typeof msg.stage === 'string' &&
      msg.stage.length > 0
    );
  }
  return false;
}

/** Validates a v101 test-seam control frame (C0 R1/R2). */
export function isCoreWriteTestSeamControlMessage(
  value: unknown
): value is CoreWriteTestSeamControlMessage {
  if (!isRecord(value)) return false;
  if (
    value.kind !== 'core-write-test-seam' ||
    value.protocolVersion !== CONTROL_WORKER_VERSION ||
    typeof value.handleId !== 'string' ||
    value.handleId.length === 0
  ) {
    return false;
  }
  switch (value.action) {
    case 'arm-pause':
      return (
        typeof value.cutpoint === 'string' &&
        VALID_PAUSE_CUTPOINTS.has(value.cutpoint) &&
        types.isSharedArrayBuffer(value.gateBuffer) &&
        value.gateBuffer.byteLength >= Int32Array.BYTES_PER_ELEMENT
      );
    case 'disarm-pause':
    case 'disarm-kill-after-commit':
    case 'disarm-drop-reply':
    case 'deliver-late-reply':
      return true;
    case 'arm-kill-after-commit':
    case 'arm-drop-reply':
      return isRecord(value.target);
    default:
      return false;
  }
}

/** Validates a v101 `CoreWriteWireReplyEnvelope` sent from worker back to Main (A2). */
export function isCoreWriteWireReplyEnvelope(value: unknown): value is CoreWriteWireReplyEnvelope {
  if (!isRecord(value)) return false;
  if (
    value.kind !== 'core-write-reply' ||
    value.protocolVersion !== CONTROL_WORKER_VERSION ||
    typeof value.hostIncarnation !== 'string' ||
    value.hostIncarnation.length === 0 ||
    typeof value.id !== 'number' ||
    !Number.isSafeInteger(value.id) ||
    value.id < 0 ||
    typeof value.operation !== 'string' ||
    value.operation.length === 0 ||
    !isRecord(value.originalKey) ||
    !isRecord(value.ack) ||
    !isControlWorkerReply(value.reply)
  ) {
    return false;
  }
  const ack = value.ack;
  const decisionValid =
    ack.decisionState === 'COMMITTED' ||
    ack.decisionState === 'NOT_COMMITTED' ||
    ack.decisionState === 'UNKNOWN';
  const productValid = typeof ack.productWritten === 'boolean' || ack.productWritten === 'unknown';
  const auditValid = typeof ack.auditWritten === 'boolean' || ack.auditWritten === 'unknown';
  if (
    ack.hostIncarnation !== value.hostIncarnation ||
    ack.commandId !== value.id ||
    ack.operation !== value.operation ||
    !isRecord(ack.originalKey) ||
    !decisionValid ||
    !productValid ||
    !auditValid ||
    !Array.isArray(ack.stages)
  ) {
    return false;
  }
  if (value.reply.status === 'ok' && ack.decisionState === 'UNKNOWN') {
    return false;
  }
  return true;
}

/** Validates a v101 `CoreWriteWireBarrierReplyMessage` sent from worker back to Main (A5). */
export function isCoreWriteWireBarrierReplyMessage(
  value: unknown
): value is CoreWriteWireBarrierReplyMessage {
  if (!isRecord(value)) return false;
  return (
    value.kind === 'core-write-barrier-reply' &&
    value.protocolVersion === CONTROL_WORKER_VERSION &&
    typeof value.hostIncarnation === 'string' &&
    value.hostIncarnation.length > 0 &&
    isRecord(value.reply) &&
    typeof value.reply.ok === 'boolean' &&
    typeof value.reply.barrierId === 'string' &&
    typeof value.reply.barrierKind === 'string' &&
    VALID_BARRIER_KINDS.has(value.reply.barrierKind)
  );
}

/** Validates a private read-only Host census query sent from Main to the Core write worker (01:46Z T25). */
export function isCoreWriteWireHostCensusQueryMessage(
  value: unknown
): value is CoreWriteWireHostCensusQueryMessage {
  if (!isRecord(value)) return false;
  return (
    value.kind === 'core-write-host-census-query' &&
    value.protocolVersion === CONTROL_WORKER_VERSION &&
    typeof value.queryId === 'number' &&
    Number.isSafeInteger(value.queryId) &&
    value.queryId > 0 &&
    typeof value.database === 'string' &&
    value.database.length > 0 &&
    typeof value.targetId === 'string' &&
    value.targetId.length > 0
  );
}

/** Validates a private active-connection control message sent from Main to the host-0 worker (K5 / A06). */
export function isCoreWriteWireActiveConnectionMessage(
  value: unknown
): value is CoreWriteWireActiveConnectionMessage {
  if (!isRecord(value)) return false;
  if (
    value.kind !== 'core-write-active-connection' ||
    value.protocolVersion !== CONTROL_WORKER_VERSION
  ) {
    return false;
  }
  if (value.action === 'revoke') {
    return typeof value.connectionId === 'string' && value.connectionId.length > 0;
  }
  if (value.action === 'register') {
    const b = value.binding;
    return (
      typeof value.dataRoot === 'string' &&
      value.dataRoot.length > 0 &&
      isRecord(b) &&
      typeof b.targetId === 'string' &&
      b.targetId.length > 0 &&
      typeof b.connectionId === 'string' &&
      b.connectionId.length > 0 &&
      typeof b.connectionGeneration === 'number' &&
      typeof b.physicalEpoch === 'string' &&
      typeof b.deploymentId === 'string' &&
      typeof b.identityId === 'string' &&
      (b.receiptStoreId === undefined ||
        b.receiptStoreId === null ||
        typeof b.receiptStoreId === 'string')
    );
  }
  return false;
}

/** Validates a private read-only Host census reply sent from the Core write worker back to Main (01:46Z T25). */
export function isCoreWriteWireHostCensusReplyMessage(
  value: unknown
): value is CoreWriteWireHostCensusReplyMessage {
  if (!isRecord(value)) return false;
  return (
    value.kind === 'core-write-host-census-reply' &&
    value.protocolVersion === CONTROL_WORKER_VERSION &&
    typeof value.queryId === 'number' &&
    Number.isSafeInteger(value.queryId) &&
    value.queryId > 0 &&
    (value.census === null || isRecord(value.census))
  );
}
