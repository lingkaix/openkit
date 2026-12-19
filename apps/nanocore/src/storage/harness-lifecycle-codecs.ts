import { SandboxPhysicalStopResultSchema } from '@openkit/protocol';
import { HarnessResultEnvelopeReaderSchema } from '@openkit/worker-protocol';
import { z } from 'zod';
import { NanoHostWorkspaceCleanupProofSchema } from './nanohost-recovery-codecs.js';
import { SandboxTurnAdmissionSchema } from './sandbox-turn-admission-codecs.js';

const identity = z.string().min(1);
const timestamp = identity;
const heldSandboxRelease = z.strictObject({
  hostDeleteReceipt: SandboxPhysicalStopResultSchema.options[1],
  workspaceCleanupReceipts: z
    .array(
      z.strictObject({
        attemptId: identity,
        receipt: NanoHostWorkspaceCleanupProofSchema,
      })
    )
    .min(1),
  storageInspectionRequestId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  qualifiedFenceRef: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .optional(),
});

const operation = z.enum([
  'session.open',
  'session.inspect',
  'turn.start',
  'turn.steer',
  'turn.interrupt',
  'session.close',
  'harness.drain',
]);
const body = z.record(z.string(), z.unknown());
const command = z
  .object({
    harnessInstanceId: identity,
    schemaVersion: z.literal(2),
    operationId: identity,
    sequence: z.number().int().nonnegative().safe(),
    operation,
    body,
  })
  .strict();
// Retained result envelopes keep the existing open descriptive extension rule.
const result = HarnessResultEnvelopeReaderSchema;
/** Existing original Vault injection lineage only; private commands cannot patch other binding fields. */
const RuntimeEnvCheckVersionCoreSchema = z.object({
  targetEnvVarName: identity.optional(),
  targetPath: identity.optional(),
  vaultReferenceId: identity,
  materialVersion: z.number().int().positive().safe(),
  grantId: identity,
  planId: identity,
  receiptId: identity,
});
const RuntimeEnvCheckVersionInputSchema = RuntimeEnvCheckVersionCoreSchema.strict().refine(
  (value) =>
    Number(value.targetEnvVarName !== undefined) + Number(value.targetPath !== undefined) === 1
);
/** Retained descriptive additions remain in the original value; validation never rewrites existing entries. */
const retainedRuntimeEnvCheckVersionSchema = RuntimeEnvCheckVersionCoreSchema.passthrough().refine(
  (value) =>
    Number(value.targetEnvVarName !== undefined) + Number(value.targetPath !== undefined) === 1
);

/** The existing sealed inspection cell shared by the original command and wait owners. */
const NanoHostSealedInspectionSlotSchema = z.strictObject({
  harnessInstanceId: identity,
  bindingRef: identity,
  operationId: z.string().regex(/^[0-9a-f]{64}$/),
  sequence: z.number().int().nonnegative().safe(),
  commandFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});

const harnessLifecycleInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('runtime.create'),
      maxActiveTurns: z.number().int().positive().safe().optional(),
      adapterId: identity,
      adapterVersion: identity,
      harnessBindingRef: identity,
      harnessCompatibilityKey: identity,
      harnessInstanceId: identity,
      imageDigest: identity,
      originPhysicalEpoch: identity,
      sandboxBindingRef: identity,
      sandboxCompatibilityKey: identity,
      sandboxIntegrationBindingRef: identity,
      sandboxRuntimeId: identity,
      runtimeTargetId: identity,
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('sandbox.claim-idle-drain'),
      sandboxRuntimeId: identity,
      sandboxBindingRef: identity,
      sandboxCompatibilityKey: identity,
      runtimeTargetId: identity,
      originPhysicalEpoch: identity,
      physicalAbsent: z.boolean(),
      timestamp,
      incoming: z
        .object({
          attemptId: identity,
          workspaceId: identity,
          threadId: identity,
          turnId: identity,
          packageSnapshotId: identity,
          backendId: identity,
        })
        .strict(),
      bindings: z.array(
        z
          .object({
            launchId: identity,
            harnessHandleId: identity,
            harnessInstanceId: identity,
            harnessBindingRef: identity,
            harnessCompatibilityKey: identity,
            participantState: z.enum(['claimed', 'closing']).nullable(),
            nativeHandleDigest: identity.nullable(),
          })
          .strict()
      ),
      replacementStorage: z
        .object({ storageRef: identity, revision: z.number().int().positive().safe() })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('harness.claim-idle-capture-drain'),
      memberHandoff: z.literal(true).optional(),
      memberCloseout: z.literal(true).optional(),
      successorAttemptId: identity.optional(),
      harnessBindingRef: identity,
      harnessInstanceId: identity,
      launchId: identity,
      harnessHandleId: identity,
      attemptId: identity,
      sandboxBindingRef: identity,
      originPhysicalEpoch: identity,
    })
    .strict()
    .refine(
      (value) => !value.memberHandoff || value.successorAttemptId !== undefined,
      'Warm member handoff requires its durable successor attempt.'
    )
    .refine(
      (value) => !(value.memberHandoff && value.memberCloseout),
      'Member close cannot be both handoff and terminal closeout.'
    )
    .refine(
      (value) => !value.memberCloseout || value.successorAttemptId === undefined,
      'Terminal member closeout has no successor attempt.'
    ),
  z
    .object({
      kind: z.literal('session-binding.initialize-check-versions'),
      harnessHandleId: identity,
      harnessInstanceId: identity,
      launchId: identity,
      expectedVersionsJson: z.string().nullable(),
      versions: z.array(RuntimeEnvCheckVersionInputSchema).nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('session-binding.append-check-version'),
      harnessHandleId: identity,
      harnessInstanceId: identity,
      launchId: identity,
      expectedVersionsJson: z.string(),
      version: RuntimeEnvCheckVersionInputSchema.refine((value) => value.targetPath !== undefined),
    })
    .strict(),
  z.object({ kind: z.literal('sandbox.restore-admission'), sandboxRuntimeId: identity }).strict(),
  z.strictObject({
    kind: z.literal('worker-retirement.cover'),
    attemptId: identity,
    expectedRevision: z.number().int().positive().safe(),
    requestDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    timestamp,
  }),
  z.strictObject({
    kind: z.literal('sandbox.dispose-idle-members'),
    attemptId: identity,
    expectedRevision: z.number().int().positive().safe(),
    /** Qualified replacement of the origin Epoch; it proves the old members physically absent. */
    priorEpoch: z
      .strictObject({
        fenceRef: z.string().regex(/^sha256:[0-9a-f]{64}$/),
        coveredGeneration: z.number().int().positive().safe(),
        observingGeneration: z.number().int().positive().safe(),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('sandbox.seal-stopped-ingress'),
    attemptId: identity,
    fenceRef: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    observingGeneration: z.number().int().positive().safe(),
    retainedReleaseProof: z.literal(true).optional(),
    noSendInspection: NanoHostSealedInspectionSlotSchema.optional(),
    stop: SandboxPhysicalStopResultSchema,
    timestamp,
  }),
  z.strictObject({
    kind: z.literal('sandbox.remove-for-harness'),
    harnessInstanceId: identity,
    proof: heldSandboxRelease.optional(),
  }),
  z.strictObject({
    kind: z.literal('sandbox.remove-by-binding'),
    sandboxBindingRef: identity,
    proof: heldSandboxRelease.optional(),
  }),
  z.object({ kind: z.literal('harness.drain'), harnessBindingRef: identity, timestamp }).strict(),
  z
    .object({
      kind: z.literal('sandbox.drain'),
      sandboxBindingRef: identity,
      originPhysicalEpoch: identity,
      retiredWorkspaceId: identity.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('sandbox.fence'),
      harnessBindingRef: identity.optional(),
      sandboxBindingRef: identity.optional(),
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('session-binding.open'),
      nativeEnvironment: z
        .object({
          agentId: identity,
          imageDigest: identity,
          defaultsDigest: identity,
          values: z.record(z.string(), z.string()),
        })
        .strict()
        .optional(),
      bindingCompatibilityKey: identity,
      launchId: identity,
      harnessHandleId: identity,
      effectiveSetupGeneration: z.number().int().nonnegative().safe(),
      harnessInstanceId: identity,
      threadId: identity,
      timestamp,
      workspaceId: identity,
    })
    .strict(),
  z
    .object({
      kind: z.literal('measured-identity.copy'),
      harnessHandleId: identity,
      imageDigest: identity,
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('operation.queue'),
      runAdmission: z
        .strictObject({
          phase: z.enum(['reserve', 'publish']),
          original: SandboxTurnAdmissionSchema,
        })
        .optional(),
      participantClaim: z
        .strictObject({
          attemptId: identity,
          agentId: identity,
          packageSnapshotId: identity,
          exposureDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
          task: z
            .strictObject({
              taskId: identity,
              dbGeneration: z.number().int().positive(),
              goalId: identity.nullable(),
            })
            .optional(),
        })
        .optional(),
      prepared: z.object({ command, wireBody: body }).strict(),
      body,
      harnessInstanceId: identity,
      operation,
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('operation.dispatch'),
      sandboxIntegrationBindingRef: identity,
      sandboxBindingRef: identity.optional(),
      observedAt: timestamp.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('operation.expire'),
      harnessBindingRef: identity,
      timestamp,
      expectedInspection: z
        .strictObject({
          operationId: z.string().regex(/^[a-f0-9]{64}$/),
          sequence: z.number().int().nonnegative().safe(),
        })
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('operation.settle'),
      sandboxIntegrationBindingRef: identity,
      result,
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('operation.unknown'),
      harnessBindingRef: identity,
      operationId: identity,
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('sandbox.reserve-delete-repeat'),
      runtimeTargetId: identity,
      originPhysicalEpoch: identity,
      stopRequestId: identity,
      deleteRepeatSupported: z.boolean(),
      timestamp,
    })
    .strict(),
  z.strictObject({
    kind: z.literal('sandbox.retire-unused-turn'),
    attemptId: identity,
    timestamp,
  }),
  z
    .object({
      kind: z.literal('sandbox.pin-boot-busy'),
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('sandbox.expire-allocating'),
      runtimeTargetId: identity,
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('sandbox.resolve-writer-hold'),
      storageRef: identity,
      expectedRevision: z.number().int().positive().safe(),
      attachmentGeneration: z.number().int().positive().safe(),
      sandboxBindingRef: identity,
      outcome: z.enum(['available', 'lost']),
      observer: z.strictObject({
        targetId: identity,
        physicalEpoch: identity,
        connectionGeneration: z.number().int().positive().safe(),
      }),
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('sandbox.adopt-idle'),
      sandboxRuntimeId: identity,
      storageRef: identity,
      expectedStorageRevision: z.number().int().positive().safe(),
      expectedAttachmentGeneration: z.number().int().positive().safe(),
      bootId: identity,
      witness: z.strictObject({
        membershipRevision: z.number().int().nonnegative().safe(),
        originPhysicalEpoch: identity,
        connectionGeneration: z.number().int().positive().safe(),
        unproved: z.literal(true).optional(),
        receipts: z.array(
          z.strictObject({
            participantId: identity,
            operationId: z.string().regex(/^[a-f0-9]{64}$/),
            sequence: z.number().int().nonnegative().safe(),
          })
        ),
      }),
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('volume.wipe-deleted-workspace'),
      workspaceId: identity,
      volumeRefs: z.array(identity).optional(),
      timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('result.acknowledge'),
      result,
      harnessBindingRef: identity,
      consumerReceipt: identity,
      timestamp,
    })
    .strict(),
]);
/** Exact domain input, with no SQL, callback or executable selector. */
export type ControlHarnessLifecycleInput = z.infer<typeof harnessLifecycleInputSchema>;

const nanoHostLocalHarnessKinds = [
  'runtime.create',
  'sandbox.remove-for-harness',
  'sandbox.remove-by-binding',
  'harness.drain',
  'sandbox.drain',
  'sandbox.fence',
  'sandbox.pin-boot-busy',
  'sandbox.expire-allocating',
  'sandbox.resolve-writer-hold',
  'sandbox.adopt-idle',
  'sandbox.reserve-delete-repeat',
  'volume.wipe-deleted-workspace',
  'session-binding.open',
  'session-binding.initialize-check-versions',
  'session-binding.append-check-version',
  'measured-identity.copy',
  'operation.expire',
  'operation.unknown',
] as const satisfies readonly ControlHarnessLifecycleInput['kind'][];

const nanoHostLocalHarnessKindSet: ReadonlySet<ControlHarnessLifecycleInput['kind']> = new Set(
  nanoHostLocalHarnessKinds
);

/** Original Harness codec and its constrained NanoHost projection share the same tuple definitions. */
export const ControlHarnessLifecycleInputSchema = Object.assign(harnessLifecycleInputSchema, {
  retainedRuntimeEnvCheckVersion: retainedRuntimeEnvCheckVersionSchema,
  nanoHostLocal: harnessLifecycleInputSchema.refine(
    (
      input
    ): input is Extract<
      ControlHarnessLifecycleInput,
      { kind: (typeof nanoHostLocalHarnessKinds)[number] }
    > => nanoHostLocalHarnessKindSet.has(input.kind),
    'Harness tuple requires deciding Core authority.'
  ),
});

/** Existing method results only; void publication is represented by null on the private peer. */
export const ControlHarnessLifecycleResultSchema = z.union([
  z.null(),
  z.number().int().nonnegative().safe(),
  z.enum(['settled', 'replayed', 'released', 'incomplete']),
  z.enum(['dispatch', 'wait', 'result_only_fallback', 'expired_to_lost', 'inactive']),
  command,
]);
export type ControlHarnessLifecycleResult = z.infer<typeof ControlHarnessLifecycleResultSchema>;
/** Trusted domain rejection; SQLite diagnostics stay in the worker failure channel. */
export class HarnessLifecycleRefusal extends Error {
  constructor(
    message: string,
    readonly exhaustedBound?: 'sandbox.activeTurns'
  ) {
    super(message);
  }
}
/** Closed private projection of existing validation and busy refusal facts. */
export const ControlHarnessLifecycleRefusalSchema = z
  .object({
    operation: z.literal('harness-lifecycle'),
    code: z.literal('harness_refused'),
    message: z.string(),
    status: z.literal(409),
    exhaustedBound: z.literal('sandbox.activeTurns').optional(),
  })
  .strict();
