import {
  ActorRefSchema,
  ExecutionAttemptIdSchema,
  NanoHostPhysicalEpochSchema,
  PolicyDocumentV1Schema,
  SandboxIncarnationIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { ControlNanoHostDesiredObjectsInputSchema } from '../hosts/nanohost-desired-objects-codecs.js';
import { CoreIdleDeleteReceiptSchema } from '../runtime/execution-step-journal.js';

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
