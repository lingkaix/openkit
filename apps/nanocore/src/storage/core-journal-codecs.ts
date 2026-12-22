import { isDeepStrictEqual } from 'node:util';
import {
  ActorRefSchema,
  ExecutionAttemptIdSchema,
  LaunchIdSchema,
  NanoHostPhysicalEpochSchema,
  PolicyDocumentV1Schema,
  RequestIdSchema,
  SandboxIncarnationIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { type WorkerLineage, WorkerLineageSchema } from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  type CoreIdleDeleteReceipt,
  CoreIdleDeleteReceiptSchema,
  type ExecutionStepRef,
} from '../runtime/execution-step-journal.js';
import type { NanoHostRetirementProof } from '../runtime/nanohost-create-journal.js';
import { WorkerImageSettlementSchema } from '../runtime/worker-image-settlements-codecs.js';
import {
  KernelExecutionGrantSchema,
  KernelExecutionProofIntentSchema,
  SelectedKernelInputSchema,
} from './control-kernel-proof-codecs.js';
import { commandInputHash } from './control-store-input.js';
import {
  type ControlNanoHostDesiredObjectsInput,
  ControlNanoHostDesiredObjectsInputSchema,
  type ControlNanoHostDesiredObjectsResult,
  type DesiredStepTransition,
  type HostTenureBinding,
  type NanoHostCoreReads,
  type StoredNanoHostDesiredObject,
} from './core-write-ports.js';
import type { CoreDb } from './db.js';
import { SchedulerExecutionAttemptSchema } from './execution-attempt-codecs.js';
import type { HostDesiredSyncObligationHooks } from './nanohost-desired-objects-native.js';
import {
  ControlWorkerFinalStatusInputSchema,
  ControlWorkerFinalStatusPayloadSchema,
} from './worker-control-final-status-codecs.js';
import { ControlCoreSharingActorSchema } from './workspace-sharing-codecs.js';

const text = z.string().min(1);
const stepRef = z
  .object({
    execution: z
      .object({ owner: z.object({ kind: z.literal('server') }).strict(), executionId: text })
      .strict(),
    stepId: text,
  })
  .strict();
const imageTarget = z
  .object({
    targetId: text,
    identityId: text,
    deploymentId: text,
    connectionGeneration: z.number().int().positive().safe(),
    physicalEpoch: text,
  })
  .strict();

/** Private transport-worker frame. The receiver decides whether first settlement is still allowed. */
export const ControlCoreIdleDeleteResultSchema = z.strictObject({
  kind: z.literal('idle-delete-result'),
  openingRequestId: z.number().int().nonnegative().safe(),
  workspaceId: WorkspaceIdSchema,
  receiptStoreId: z.string().regex(/^[a-f0-9]{64}$/),
  receipt: CoreIdleDeleteReceiptSchema,
  resultOnly: z.boolean(),
});
export type ControlCoreIdleDeleteResult = z.output<typeof ControlCoreIdleDeleteResultSchema>;

/** Finds the original Workspace gate without a Main database reader. */
export const ControlCoreIdleDeleteScopeSchema = z.strictObject({
  kind: z.literal('idle-delete-scope'),
  openingRequestId: z.number().int().nonnegative().safe(),
  requestId: z.string().regex(/^[0-9a-f]{64}$/),
});
/** Original storage and Host selection recorded before the read-only system request. */
export const RetirementInspectionIntentSchema = z.object({
  requestId: z.string().regex(/^[0-9a-f]{64}$/),
  incarnationId: SandboxIncarnationIdSchema,
  target: imageTarget.extend({ receiptStoreId: text }),
  storageRef: text,
  workspaceId: text,
  attachmentGeneration: z.number().int().positive().safe(),
  revision: z.number().int().positive().safe(),
  scopeDigest: text,
  layoutDigest: text,
  targets: z.array(z.object({ target: text, volumeRef: text })),
  detachedStopDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
export type RetirementInspectionIntent = z.output<typeof RetirementInspectionIntentSchema>;

/** Normalized byte verdict carried only by the authenticated NanoHost result channel. */
export const RetirementInspectionReceiptSchema = z.object({
  observer: RetirementInspectionIntentSchema.shape.target,
  requestId: RetirementInspectionIntentSchema.shape.requestId,
  result: z.union([
    z.strictObject({ failureCode: z.literal('effect_failed') }),
    z.object({
      storageRef: text,
      state: z.enum([
        'missing',
        'initializing',
        'available',
        'attached',
        'incomplete',
        'unknown',
        'conflicted',
      ]),
      layoutDigest: text.nullable(),
      scopeDigest: text.nullable(),
      attachment: z
        .object({
          generation: z.number().int().positive().safe(),
          sandboxId: SandboxIncarnationIdSchema,
        })
        .nullable(),
      capacity: z
        .object({
          availableBytes: z.number().int().nonnegative().safe(),
          totalBytes: z.number().int().nonnegative().safe(),
        })
        .refine(({ availableBytes, totalBytes }) => availableBytes <= totalBytes),
      targets: z.array(z.object({ target: text, volumeRef: text, initialized: z.boolean() })),
    }),
  ]),
});

/** First-use byte evidence can enter the journal only through the private result channel. */
export const ControlCoreRetirementInspectionResultSchema = z.strictObject({
  kind: z.literal('retirement-inspection-result'),
  openingRequestId: ControlCoreIdleDeleteScopeSchema.shape.openingRequestId,
  workspaceId: text,
  receipt: RetirementInspectionReceiptSchema,
});
export type ControlCoreRetirementInspectionResult = z.output<
  typeof ControlCoreRetirementInspectionResultSchema
>;
const ControlCoreRetirementInspectionScopeSchema = ControlCoreIdleDeleteScopeSchema.extend({
  kind: z.literal('retirement-inspection-scope'),
});

/** A private writer request bound to the original Workspace lease and Core opening. */
const ControlCoreRetirementInspectionIntentSchema = z.strictObject({
  kind: z.literal('retirement-inspection-intent'),
  openingRequestId: ControlCoreIdleDeleteScopeSchema.shape.openingRequestId,
  workspaceId: WorkspaceIdSchema,
  incarnationId: SandboxIncarnationIdSchema,
  targetId: text,
  originPhysicalEpoch: NanoHostPhysicalEpochSchema,
  releaseAttemptId: ExecutionAttemptIdSchema.optional(),
  timestamp: z.iso.datetime(),
});
export type ControlCoreRetirementInspectionIntent = z.output<
  typeof ControlCoreRetirementInspectionIntentSchema
>;

/** These requests are admitted only on the opening-bound transport result port. */
export const ControlCoreNanoHostResultInputSchema = z.discriminatedUnion('kind', [
  ControlCoreIdleDeleteScopeSchema,
  ControlCoreIdleDeleteResultSchema,
  ControlCoreRetirementInspectionScopeSchema,
  ControlCoreRetirementInspectionIntentSchema,
  ControlCoreRetirementInspectionResultSchema,
]);
export type ControlCoreNanoHostResultInput = z.output<typeof ControlCoreNanoHostResultInputSchema>;

const nanoHostResultKinds = new Set<unknown>(
  ControlCoreNanoHostResultInputSchema.options.map((schema) => schema.shape.kind.value)
);

/** Selects private-port journal frames by tag, without decoding their payload. */
export function isNanoHostResultInput(input: unknown): input is ControlCoreNanoHostResultInput {
  if (input === null || typeof input !== 'object') return false;
  const prototype = Object.getPrototypeOf(input);
  return (
    (prototype === Object.prototype || prototype === null) &&
    nanoHostResultKinds.has(Reflect.get(input, 'kind'))
  );
}

/** The original normalized Harness result and its exact idle consumer. */
export const CoreIdleHarnessConsumptionEvidenceSchema = z.strictObject({
  key: z.strictObject({
    harnessBindingRef: text.max(512),
    operationId: z.string().regex(/^[a-f0-9]{64}$/),
    sequence: z.number().int().nonnegative().safe(),
    resultFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  consumer: z.strictObject({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    launchId: LaunchIdSchema,
    harnessHandleId: text.max(512),
  }),
});

export type CoreIdleHarnessConsumptionEvidence = z.infer<
  typeof CoreIdleHarnessConsumptionEvidenceSchema
>;

export const ControlCoreIdleHarnessConsumptionInputSchema =
  CoreIdleHarnessConsumptionEvidenceSchema.extend({ observedAt: z.iso.datetime().optional() });

export type ControlCoreIdleHarnessConsumptionInput = z.infer<
  typeof ControlCoreIdleHarnessConsumptionInputSchema
>;

/** Exact result frame for the original acquisition under the current admitted NanoHost read. */
export const ControlCoreImageResultSchema = z
  .object({
    kind: z.literal('image-result'),
    ref: stepRef,
    settlement: WorkerImageSettlementSchema.extend({ operation: z.literal('image.acquire') }),
    target: imageTarget,
  })
  .strict();

export type ControlCoreImageResult = z.infer<typeof ControlCoreImageResultSchema>;

const finalClocks = { acceptedAt: z.iso.datetime(), eventAcceptedAt: z.iso.datetime() };
const finalFingerprint = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Closed Core command carried under the existing Worker final-status byte admission. */
export const ControlCoreNanoHostFinalInputSchema = ControlWorkerFinalStatusInputSchema.omit({
  byteLength: true,
}).extend({
  sandboxBindingRef: text.max(512),
  payload: ControlWorkerFinalStatusPayloadSchema.extend(finalClocks),
});

/** The original Core intake, with the first decision class distinct from a Native replay. */
export const CoreNanoHostFinalIntakeSchema = z
  .object({
    kind: z.enum(['decided', 'cancellation-decided']),
    fingerprint: finalFingerprint,
    ...finalClocks,
  })
  .strict();

/** Exact reply to the Native final writer. A preparation grant cannot authorize a final. */
export const ControlCoreNanoHostFinalDecisionSchema = CoreNanoHostFinalIntakeSchema.extend({
  kind: z.enum(['decided', 'cancellation-decided', 'replay']),
  grant: KernelExecutionGrantSchema.options[1],
});

/** First observation and inspection both carry the exact committed Core receipt. */
export const ControlCoreNanoHostAcceptedFinalResultSchema = z.union([
  z
    .object({
      state: z.enum(['applied', 'inspect-original']),
      receipt: z
        .object({
          intent: KernelExecutionProofIntentSchema,
          disposition: z.literal('applied'),
          receiptDigest: finalFingerprint,
          result: z.object({ step: stepRef }).strict(),
        })
        .strict(),
    })
    .strict(),
  z.object({ state: z.enum(['unknown', 'conflict']) }).strict(),
]);

export type ControlCoreNanoHostAcceptedFinalResult = z.infer<
  typeof ControlCoreNanoHostAcceptedFinalResultSchema
>;

/** Exact original claim and the Native placement of the proposed materialization. */
export const ControlNanoHostMaterializationPreparationInputSchema = z.strictObject({
  attemptId: ExecutionAttemptIdSchema,
  queueEntryId: text,
  admissionHash: finalFingerprint,
  selectedInput: SelectedKernelInputSchema.shape.input,
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  launchId: LaunchIdSchema,
  inputRef: text,
  bindingRef: text,
  target: imageTarget.extend({ physicalEpoch: NanoHostPhysicalEpochSchema }),
  observedAt: z.iso.datetime().optional(),
});

export type ControlNanoHostMaterializationPreparationInput = z.infer<
  typeof ControlNanoHostMaterializationPreparationInputSchema
>;

/** First submission names the attempt and the exact admitted Native placement. */
export const ControlNanoHostFirstSubmissionInputSchema = z
  .object({
    attemptId: ExecutionAttemptIdSchema,
    observedAt: z.string().datetime().optional(),
    placement: z
      .object({
        runtimeTargetId: text,
        identityId: text,
        deploymentId: text,
        physicalEpoch: NanoHostPhysicalEpochSchema,
        connectionGeneration: z.number().int().positive().safe(),
      })
      .strict(),
  })
  .strict();
/** The private Worker frame carries placement facts only, with peer handles supplied by the writer. */
export type ControlNanoHostFirstSubmissionInput = z.infer<
  typeof ControlNanoHostFirstSubmissionInputSchema
>;

/** A replay carries the original submitted attempt without another dispatch permission. */
export const ControlNanoHostFirstSubmissionResultSchema = z
  .object({
    state: z.enum(['admitted-now', 'inspect-original']),
    attempt: SchedulerExecutionAttemptSchema.extend({
      backendId: z.literal('nanohost'),
      launchId: LaunchIdSchema,
      inputRef: text,
      bindingRef: text,
      operationId: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      deadline: z.string().datetime(),
    }).strict(),
  })
  .strict();
/** Complete submitted attempt and a decision state that distinguishes the first ACK from an inspection. */
export type ControlNanoHostFirstSubmissionResult = z.infer<
  typeof ControlNanoHostFirstSubmissionResultSchema
>;

const endedWorkerStep = z.strictObject({ stepId: text.max(128), digest: finalFingerprint });

/** Original Workspace handoff, Native fence and scoped release occurrence. */
export const ControlNanoHostTerminalReleaseInputSchema = z.strictObject({
  attemptId: ExecutionAttemptIdSchema,
  target: imageTarget,
  fenceRef: text.max(512),
  coveredScopeRefs: z.array(text.max(512)).min(1).max(5),
  recoveryExpectedRevision: z.number().int().positive().safe().optional(),
  workspaceExecutionId: text.max(128),
  workspaceSteps: z.strictObject({
    terminal: endedWorkerStep,
    output: endedWorkerStep,
    evidence: endedWorkerStep,
    collection: endedWorkerStep,
    consume: endedWorkerStep,
    release: endedWorkerStep,
  }),
});

export type ControlNanoHostTerminalReleaseInput = z.infer<
  typeof ControlNanoHostTerminalReleaseInputSchema
>;

/** Publicly admitted scoped abandonment; proof, grant, fence and Workspace lineage are rebuilt by the owner. */
export const ControlNanoHostAttemptAbandonmentInputSchema = z.strictObject({
  attemptId: ExecutionAttemptIdSchema,
  requestId: RequestIdSchema,
  expectedRevision: z.number().int().positive().safe(),
  actor: ControlCoreSharingActorSchema,
  scopes: z
    .array(
      z.strictObject({
        scopeRef: text.max(512),
        missingHandoffRefs: z.array(text.max(512)).max(4),
      })
    )
    .min(1)
    .max(5),
});
export type ControlNanoHostAttemptAbandonmentInput = z.infer<
  typeof ControlNanoHostAttemptAbandonmentInputSchema
>;

/** The same release command can close a positively non-submitted preparation without a consume step. */
export const ControlNanoHostPreparationReleaseInputSchema =
  ControlNanoHostTerminalReleaseInputSchema.pick({
    attemptId: true,
    target: true,
    fenceRef: true,
    coveredScopeRefs: true,
  }).extend({ recoveryExpectedRevision: z.number().int().positive().safe() });
export type ControlNanoHostPreparationReleaseInput = z.infer<
  typeof ControlNanoHostPreparationReleaseInputSchema
>;

/** Closes the original preparation after its pinned image or Sandbox cleanup proof and Workspace release. */
export const ControlNanoHostUnusedPreparationReleaseInputSchema =
  ControlNanoHostPreparationReleaseInputSchema.omit({ recoveryExpectedRevision: true }).extend({
    coveredScopeRefs: z.array(text.max(512)).min(1).max(4),
    unusedPreparation: z.literal(true),
  });
export type ControlNanoHostUnusedPreparationReleaseInput = z.infer<
  typeof ControlNanoHostUnusedPreparationReleaseInputSchema
>;

/** Settles the handed-off original binding after its exact pre-Worker cleanup. */
export const ControlNanoHostReadyBindingPreparationReleaseInputSchema =
  ControlNanoHostPreparationReleaseInputSchema.omit({ recoveryExpectedRevision: true }).extend({
    coveredScopeRefs: z.array(text.max(512)).min(1).max(4),
    readyBindingPreparation: z.literal(true),
  });
export type ControlNanoHostReadyBindingPreparationReleaseInput = z.infer<
  typeof ControlNanoHostReadyBindingPreparationReleaseInputSchema
>;

/** Release-authored bounds are part of the fixed reviewed template, never operator configuration. */
export const SECURITY_CONTAINMENT_LIMITS = Object.freeze({
  version: 'containment/v1',
  currentServer: 8,
  currentWorkspace: 2,
  cumulativeServer: 16,
  cumulativeWorkspace: 4,
  windowSeconds: 3_600,
  pendingServer: 16,
  pendingWorkspace: 4,
  actionSeconds: 60,
  reviewSeconds: 86_400,
});

/** Sensor and gap evidence have their own finite release bounds, independent of effect capacity. */
export const SECURITY_OBSERVATION_LIMITS = Object.freeze({
  perRun: 1,
  workspaceWindow: 16,
  serverWindow: 64,
  gapWindow: 16,
});

/** Closed existing Core producer decisions; callers cannot provide permission or capacity results. */
export const ControlSandboxReleaseRefusalHandoffSchema = z.strictObject({
  kind: z.literal('sandbox-release-refusal-handoff'),
  ref: stepRef,
  workspaceFence: z.strictObject({
    workspaceId: WorkspaceIdSchema,
    executionId: text,
    stepId: text,
  }),
});

export const UndeliveredRefusalSuccessorSchema = z.strictObject({
  attemptId: text,
  workspaceId: WorkspaceIdSchema,
  stage: z.enum(['close', 'hold', 'origin-ended', 'teardown', 'release']),
});

export const SandboxReleaseRefusalAttachmentSchema = z.strictObject({
  storageRef: text,
  workSlotRef: text,
  attachmentGeneration: z.number().int().safe().positive(),
  revision: z.number().int().safe().positive(),
});

/** Exact registered file selected by an attempt's Core authority for a query-only peer. */
export const ControlAttemptWorkspaceFileSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  workspaceIdentity: z.string().regex(/^\d+:\d+$/),
  generation: z.number().int().safe().positive(),
});

export const ControlCoreJournalInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('read-original-allocation'),
    ownerIdentity: z.string().regex(/^\d+:\d+$/),
    key: z.strictObject({
      storageRef: z.string().min(1).optional(),
      runtimeTargetId: z.string().min(1).optional(),
      originPhysicalEpoch: z.string().min(1).optional(),
      createRequestId: z.string().min(1),
      sandboxRuntimeId: z.string().min(1),
      sandboxBindingRef: z.string().min(1),
      expectedGeneration: z.number().int().safe().positive().optional(),
    }),
  }),
  z.strictObject({
    kind: z.literal('read-original-create-workspace'),
    workspaceId: WorkspaceIdSchema,
    attemptId: ExecutionAttemptIdSchema,
  }),
  z.strictObject({
    kind: z.literal('read-original-stop-workspace'),
    workspaceId: WorkspaceIdSchema,
    attemptId: ExecutionAttemptIdSchema,
  }),
  z
    .object({
      kind: z.literal('containment-inspect'),
      policy: PolicyDocumentV1Schema,
      workspaceId: WorkspaceIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('containment-check'),
      policy: PolicyDocumentV1Schema,
      ref: stepRef,
    })
    .strict(),
  z
    .object({
      kind: z.literal('containment-settle'),
      policy: PolicyDocumentV1Schema,
      ref: stepRef,
    })
    .strict(),
  z
    .object({ kind: z.literal('containment-cancel'), policy: PolicyDocumentV1Schema, ref: stepRef })
    .strict(),
  z
    .object({
      kind: z.literal('containment-outcome'),
      policy: PolicyDocumentV1Schema,
      ref: stepRef,
    })
    .strict(),
  z
    .object({ kind: z.literal('containment-review'), policy: PolicyDocumentV1Schema, ref: stepRef })
    .strict(),
  z
    .object({ kind: z.literal('containment-stop'), policy: PolicyDocumentV1Schema, ref: stepRef })
    .strict(),
  z
    .object({
      kind: z.literal('containment-stop-outcome'),
      policy: PolicyDocumentV1Schema,
      ref: stepRef,
    })
    .strict(),
  z
    .object({
      kind: z.literal('image-intent'),
      objectId: text,
      imageReference: text,
      workId: text,
      actor: ActorRefSchema,
      target: imageTarget,
      settlementMeta: z
        .object({
          operation: z.literal('image.acquire'),
          authoredArtifactId: text,
          authoredArtifactVersion: z.literal(1),
          authoredContentDigest: text,
          inputDigest: text,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('host-desired-objects'),
      mutation: ControlNanoHostDesiredObjectsInputSchema,
    })
    .strict(),
  z.object({ kind: z.literal('image-abandon'), ref: stepRef, accepted: z.boolean() }).strict(),
  z
    .object({
      kind: z.literal('sandbox-release-refusal'),
      sandboxBindingRef: text.max(512),
      integrationBindingRef: text.max(512),
      target: z
        .object({
          targetId: text,
          identityId: text,
          deploymentId: text,
          connectionGeneration: z.number().int().positive().safe(),
          physicalEpoch: NanoHostPhysicalEpochSchema,
        })
        .strict(),
    })
    .strict(),
  ControlSandboxReleaseRefusalHandoffSchema,
  UndeliveredRefusalSuccessorSchema.extend({ kind: z.literal('undelivered-refusal-successor') }),
  z
    .object({
      kind: z.literal('idle-intent'),
      intentJson: text,
      processWitness: text,
      backendId: text,
      attemptId: text,
      identity: z
        .object({
          launchId: text,
          backendKind: z.literal('openshell'),
          backendSessionId: SandboxIncarnationIdSchema,
          deploymentId: text,
          packageSnapshotId: text,
          runtimeTargetId: text,
          stagingDirectoryRef: text,
          transientProviderInstanceId: text.nullable(),
        })
        .strict(),
      package: z
        .object({
          workspaceId: text,
          threadId: text,
          turnId: text,
          launchId: text,
          snapshotId: text,
          triggerActor: ActorRefSchema,
        })
        .strict(),
      originPhysicalEpoch: text,
      sandboxBindingRef: text,
      sandboxId: SandboxIncarnationIdSchema.optional(),
      incomingRetirementClaim: z
        .object({
          attemptId: text,
          workspaceId: text,
          threadId: text,
          turnId: text,
          launchId: text,
        })
        .strict()
        .optional(),
      predecessor: z
        .object({ ref: stepRef, revision: z.number().int().positive().safe() })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('idle-settle'),
      intentJson: text,
      state: z.enum(['completed', 'failed', 'unknown']),
      resultFingerprint: text.optional(),
      candidateDigest: z
        .string()
        .regex(/^sha256:[0-9a-f]{64}$/)
        .optional(),
      processWitness: text,
    })
    .strict(),
]);
/** Exact existing Core tuple input, never a SQL or callback API. */
export type ControlCoreJournalInput = z.infer<typeof ControlCoreJournalInputSchema>;

/** Decodes the original containment step's one immutable lineage and matching Workspace. */
export function readCoreJournalLineage(inputRefs: readonly string[]): WorkerLineage {
  const lineages = inputRefs.filter((ref) => ref.startsWith('lineage:'));
  const workspaces = inputRefs.filter((ref) => ref.startsWith('workspace:'));
  if (lineages.length !== 1 || workspaces.length !== 1)
    throw new CoreJournalRefusal('Containment original lineage is uncertain.');
  const lineage = WorkerLineageSchema.parse(JSON.parse(lineages[0]!.slice(8)));
  if (workspaces[0] !== `workspace:${lineage.workspaceId}`)
    throw new CoreJournalRefusal('Containment original Workspace conflicts with its lineage.');
  return lineage;
}
/** Closed owner refusal; database errors remain private native causes. */
export class CoreJournalRefusal extends Error {
  constructor(
    message: string,
    readonly reasonCode?: 'idle_cleanup_result_only' | 'image_result_conflict',
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}
/** A known domain refusal retains its original message and result-only classification. */
export const ControlCoreJournalRefusalSchema = z
  .object({
    operation: z.literal('core-journal'),
    code: z.literal('core_journal_refused'),
    message: text,
    status: z.union([z.literal(400), z.literal(409)]),
    reasonCode: z
      .enum([
        'idle_cleanup_result_only',
        'image_result_conflict',
        'nanohost_object_set_bound_exceeded',
        'nanohost_object_spec_conflict',
        'nanohost_object_sync_rejected',
        'nanohost_object_protocol_fault',
      ])
      .optional(),
  })
  .strict();

export function isNanoHostResultCoreJournalKind(kind: string): boolean {
  return (
    kind === 'idle-delete-result' ||
    kind === 'idle-delete-scope' ||
    kind === 'retirement-inspection-intent' ||
    kind === 'retirement-inspection-result' ||
    kind === 'retirement-inspection-scope'
  );
}

/** Named scope-ref prefix for Core idle-delete execution steps (single owner for producer + matcher, ruling 6). */
export const IDLE_DELETE_SCOPE_REF_PREFIX = 'idle-delete-scope/v1:' as const;

/** Formats the named idle-delete occurrence scope ref written into `control.inputRefs`. */
export function formatIdleDeleteScopeRef(input: Readonly<Record<string, unknown>>): string {
  return `${IDLE_DELETE_SCOPE_REF_PREFIX}${commandInputHash(input)}`;
}

/**
 * Matches an idle-delete execution step's `inputRefs` against `(attemptId, incarnationId)`.
 * Uses the named `idle-delete-scope/v1:<hash>` entry when present, and keeps DA-1 read support
 * for retained rows persisted with the raw positional `commandInputHash({ attemptId, sandboxId })`.
 */
export function matchesIdleDeleteScopeRefs(
  inputRefs: readonly string[],
  attemptId: string,
  incarnationId: string
): boolean {
  const expectedHash = commandInputHash({ attemptId, sandboxId: incarnationId });
  const tagged = inputRefs.filter((ref) => ref.startsWith(IDLE_DELETE_SCOPE_REF_PREFIX));
  if (tagged.length > 0) {
    return tagged.length === 1 && tagged[0] === `${IDLE_DELETE_SCOPE_REF_PREFIX}${expectedHash}`;
  }
  return inputRefs.length === 0 || inputRefs.includes(expectedHash);
}

/** Out-of-band worker runtime hooks for Core journal execution (never placed inside frozen commands, D1-W11-3). */
export interface CoreJournalWorkerHooks {
  readonly beforeWithdrawDecision: () => void;
  readonly withFreshReadOnlyNative: <Value>(
    path: string,
    read: (freshNative: Database.Database) => Value
  ) => Value;
  readonly verifyPhysicalEpochReplacementFence: (
    dataRoot: string,
    input: Parameters<HostDesiredSyncObligationHooks['verifyPhysicalEpochReplacementFence']>[0]
  ) => boolean;
  readonly readAuthoritativeReadyFacts: (
    dataRoot: string,
    targetId: string
  ) => HostTenureBinding | null;
  readonly verifyNativeHandoffReceipt: (
    dataRoot: string,
    input: {
      readonly targetId: string;
      readonly objectId: string;
      readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
      readonly originalKey: string;
      readonly resultDigest: string;
      readonly meta: Record<string, unknown>;
    }
  ) => boolean;
}

/**
 * Worker-only desired-object and obligation bridge passed by `control-store-worker.ts` into
 * Core journal transaction handlers so Main-reachable `core-journal-native.ts` never imports
 * worker-only desired-object SQL owners (W1 Rule b2).
 */
export interface CoreJournalDesiredBridge {
  readonly applyDesiredObjectsMutation: (
    sqlite: Database.Database,
    rawInput: ControlNanoHostDesiredObjectsInput,
    obligationHooks: HostDesiredSyncObligationHooks,
    observedAt: string
  ) => ControlNanoHostDesiredObjectsResult;
  readonly readDesiredObject: (
    sqlite: Database.Database,
    targetId: string,
    objectId: string
  ) => StoredNanoHostDesiredObject | null;
  readonly reconcileOutbox: (
    sqlite: Database.Database,
    input: {
      readonly targetId: string;
      readonly objectId: string;
      readonly handoffKind: 'image-prepared' | 'sandbox-runtime';
    },
    obligationHooks: HostDesiredSyncObligationHooks
  ) => unknown;
  readonly buildObligationHooks: (
    db: CoreDb,
    writers: {
      readonly settleIdleDelete: (...args: never[]) => unknown;
      readonly writeInspectionStep: (...args: never[]) => unknown;
      readonly settleInspectionResult: (...args: never[]) => unknown;
    },
    hooks: CoreJournalWorkerHooks,
    nanoHost?: NanoHostCoreReads
  ) => HostDesiredSyncObligationHooks;
  readonly applyCoreImageResult: (
    db: CoreDb,
    input: ControlCoreImageResult,
    nanoHost: NanoHostCoreReads | undefined,
    expectedTarget?: unknown,
    decision?: DesiredStepTransition
  ) => string;
  readonly abandonCoreImage: (db: CoreDb, ref: ExecutionStepRef, accepted: boolean) => void;

  readonly verifyFreshNativeIdleResident: (input: {
    readonly db: CoreDb;
    readonly nativePath: string;
    readonly hooks: CoreJournalWorkerHooks;
    readonly backendId: string;
    readonly packageScope: {
      readonly scope: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly launchId: string;
      };
      readonly snapshotId: string;
    };
    readonly sandboxBindingRef: string;
    readonly targetId: string;
    readonly originPhysicalEpoch: string;
    readonly sandboxId: string;
    readonly cleanup: boolean;
    readonly mountedWithdrawal: boolean;
    readonly hasOriginalPlacement: boolean;
    readonly refusal: boolean;
    readonly attemptId: string;
    readonly warmClose: string | null;
  }) => boolean;
  readonly evaluateRetainedExactStopForIdleDelete: (
    existingDesired: StoredNanoHostDesiredObject,
    input: {
      readonly deleteRequestId: string;
      readonly sandboxId: string;
      readonly originPhysicalEpoch: string;
      readonly observer: {
        readonly targetId: string;
        readonly identityId: string;
        readonly deploymentId: string;
        readonly physicalEpoch: string;
        readonly connectionGeneration: number;
      };
    }
  ) => CoreIdleDeleteReceipt | null;
  readonly isImageDesiredObjectAlreadyObservable: (db: CoreDb, ref: ExecutionStepRef) => boolean;
  readonly withdrawCancelledImageDesiredObject: (
    db: CoreDb,
    ref: ExecutionStepRef,
    obligationHooks: HostDesiredSyncObligationHooks
  ) => void;
  readonly commitRetirementInspectionSettlement: (
    core: CoreDb,
    original: unknown,
    receipt: unknown,
    writers: {
      readonly writeInspectionStep: (...args: never[]) => unknown;
      readonly settleInspectionResult: (...args: never[]) => unknown;
    }
  ) => void;
}

/** Replays positive receipts and permits failure replay only on a later generation. */
export function requireNanoHostJournalResultReplay(
  original: { result: object; observer: NanoHostRetirementProof['observer'] },
  received: { result: object; observer: NanoHostRetirementProof['observer'] }
): void {
  const { connectionGeneration, ...target } = original.observer;
  const { connectionGeneration: current, ...observed } = received.observer;
  if (
    !isDeepStrictEqual(target, observed) ||
    !isDeepStrictEqual(original.result, received.result) ||
    current < connectionGeneration ||
    ('failureCode' in original.result && current === connectionGeneration)
  )
    throw new CoreJournalRefusal('NanoHost effect receipt replay conflicts.');
}
