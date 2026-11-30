import { entityIdPattern } from '@openkit/protocol';
import { z } from 'zod';

const identity = z.string().min(1);
const revision = z.number().int().nonnegative().safe();
const layout = z
  .object({
    family: z.string().nullable(),
    version: z.string().nullable(),
    uid: revision,
    gid: revision,
    workingDirectory: identity,
    platform: z.object({ architecture: identity, os: identity }).strict(),
    targets: z.array(z.object({ target: identity }).strict()),
  })
  .strict();
const target = z
  .object({ active: z.boolean(), initialized: z.boolean(), target: identity, volumeRef: identity })
  .strict();
const contributor = z
  .object({
    attachmentGeneration: revision,
    contributorRef: identity,
    createdAt: identity,
    goalId: z.string().nullable(),
    purpose: z.enum(['work', 'independent-review']),
    responsibleUserId: identity,
    storageRef: identity,
    taskId: z.string().nullable(),
    threadId: identity,
    workspaceId: identity,
    workSlotRef: identity,
  })
  .strict();
/** Complete existing private binding result; unknown authority-bearing fields never cross the peer. */
const workerStorageBindingSchema = z
  .object({
    attachmentGeneration: revision,
    contributors: z.array(contributor),
    createdAt: identity,
    currentSandboxBindingRef: z.string().nullable(),
    deploymentId: identity,
    layout,
    layoutDigest: identity,
    purgedAt: z.string().nullable(),
    revision,
    runtimeTargetId: identity,
    sandboxId: z.string().regex(entityIdPattern('sbx')),
    scopeDigest: identity,
    state: z.enum(['idle', 'reserved', 'attached', 'unknown', 'purge-pending', 'purged']),
    storageRef: identity,
    targets: z.array(target),
    updatedAt: identity,
    workspaceId: identity,
  })
  .strict();
/** Closed ephemeral Native ACK; missing or unknown provenance never becomes affirmative. */
export const ControlWorkerStorageResultSchema = z
  .object({ binding: workerStorageBindingSchema, firstCommit: z.boolean() })
  .strict();
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const requestUuid = z
  .string()
  .uuid()
  .refine((value) => value !== '00000000-0000-0000-0000-000000000000');
/** Exact authorized create handoff; connection authority is checked again inside the Native transaction. */
export const WorkerStoragePlacementInputSchema = z
  .object({
    target: z
      .object({
        identityId: identity,
        deploymentId: identity,
        connectionGeneration: revision.positive(),
        originHostEpochId: z.string().regex(entityIdPattern('hepoch')),
      })
      .strict(),
    createAttemptId: z.string().regex(entityIdPattern('attempt')),
    createOperationId: identity,
    createPayloadDigest: digest,
    createPrincipalRef: identity,
    createDeadline: z.string().datetime({ offset: true }),
    providerGatewayRef: identity,
    providerWorkspace: identity,
    providerMappingVersion: z.literal(1),
    providerRequestUuid: requestUuid.nullable(),
    projection: z
      .object({
        sandboxBindingRef: identity,
        sandboxIntegrationBindingRef: identity,
        sandboxCompatibilityKey: digest,
        imageDigest: digest,
        environmentClass: identity,
        maxOpenSessions: revision.min(2),
        maxHarnesses: revision.min(2),
        maxActiveTurns: revision.positive(),
      })
      .strict(),
  })
  .strict();
/** Original persisted claim. Unknown additive columns have no authority and are ignored on read. */
export const WorkerStoragePlacementRecordSchema = z.object({
  schemaVersion: z.literal(1),
  sandboxRuntimeId: z.string().regex(entityIdPattern('sbxi')),
  runtimeTargetId: identity,
  originHostEpochId: z.string().regex(entityIdPattern('hepoch')),
  storageRef: z.string().regex(entityIdPattern('wst')),
  writerGeneration: revision.positive(),
  providerGatewayRef: identity,
  providerWorkspace: identity,
  providerAddress: z.string().regex(/^nh-[a-z2-7]{16}$/),
  providerMappingVersion: z.literal(1),
  createAttemptId: z.string().regex(entityIdPattern('attempt')),
  createOperationId: identity,
  createPayloadDigest: digest,
  createPrincipalRef: identity,
  createDeadline: z.string().datetime({ offset: true }),
  providerRequestUuid: requestUuid.nullable(),
  providerNativeId: identity.nullable(),
  releaseProofRef: identity.nullable(),
});
/** Pure storage command members frozen before reservation; not a retained row or authority. */
export interface WorkerStorageReservationProjection {
  readonly attachmentGeneration: number;
  readonly layoutDigest: string;
  readonly scopeDigest: string;
  readonly storageRef: string;
  readonly targets: readonly { readonly target: string; readonly volumeRef: string }[];
}

/** Private Core-to-Native original create facts, not a provider receipt or retry grant. */
export type WorkerStoragePlacementInput = z.infer<typeof WorkerStoragePlacementInputSchema>;
/** Original-scope projection consumed by inspection, recovery and the NanoHost adapter. */
export type WorkerStoragePlacementRecord = z.infer<typeof WorkerStoragePlacementRecordSchema>;
const clock = { now: z.string().optional() };
const selected = {
  ...clock,
  adjudicatedThreadIds: z.array(identity).optional(),
  expectedRevision: revision,
  goalId: z.string().nullable().optional(),
  layout,
  purpose: z.enum(['work', 'independent-review']),
  responsibleUserId: identity,
  storageRef: identity,
  taskId: z.string().nullable().optional(),
  threadId: identity,
  workspaceId: identity,
  authorizedContributorRefs: z.array(identity),
};
const reservation = {
  agentSessionId: identity,
  reuseWorkSlotRef: identity.optional(),
  runtimeTargetId: identity,
};
const exact = {
  ...clock,
  storageRef: identity,
  expectedRevision: revision,
  attachmentGeneration: revision,
};
/** Result from A2's admitted Create consumer, paired with its original placement and authenticated connection. */
const originalCreateSuccess = z
  .object({
    original: WorkerStoragePlacementRecordSchema.strict(),
    connectionGeneration: revision.positive(),
    result: z
      .object({
        sandboxId: identity,
        state: identity,
        providerNativeId: identity.refine((value) => !/[\r\n\0]/.test(value)),
        storage: z
          .object({
            storageRef: identity,
            attachmentGeneration: revision.positive(),
            scopeDigest: digest,
            layoutDigest: digest,
            targets: z.array(target.omit({ active: true })),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
/** One closed binding lifecycle family; current callbacks are evaluated on Main after native open. */
export const ControlWorkerStorageInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...selected,
      ...reservation,
      kind: z.literal('create-and-reserve'),
      placement: WorkerStoragePlacementInputSchema,
      deploymentId: identity,
    })
    .strict(),
  z
    .object({
      ...selected,
      ...reservation,
      kind: z.literal('reserve-existing'),
      placement: WorkerStoragePlacementInputSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('bind-placement-native-id'),
      original: WorkerStoragePlacementRecordSchema.strict(),
      providerNativeId: identity,
    })
    .strict(),
  z
    .object({
      ...selected,
      reuseWorkSlotRef: identity.optional(),
      kind: z.literal('admit-contributor'),
      agentSessionId: identity,
      admissionAttemptId: z.string().regex(entityIdPattern('attempt')),
    })
    .strict(),
  z
    .object({
      ...exact,
      kind: z.literal('activate'),
      sandboxBindingRef: identity,
      targets: z.array(target),
      createSuccess: originalCreateSuccess.optional(),
    })
    .strict(),
  z
    .object({
      ...exact,
      kind: z.literal('release'),
      cleanupProved: z.boolean(),
      sandboxBindingRef: z.string().nullable().optional(),
    })
    .strict(),
  z.object({ ...exact, kind: z.literal('mark-unknown') }).strict(),
  z
    .object({
      ...clock,
      kind: z.literal('purge-pending'),
      storageRef: identity,
      expectedRevision: revision,
      // Exact active Scheduler rows observed by the existing surviving-work admission, never a new scheduler authority.
      schedulerRows: z.array(
        z
          .object({
            queueEntryId: identity,
            status: identity,
            turnId: identity,
            choice: z.string().nullable(),
          })
          .strict()
      ),
    })
    .strict(),
  z
    .object({
      ...clock,
      kind: z.literal('purge-settle'),
      storageRef: identity,
      expectedRevision: revision,
      outcome: z.enum(['purged', 'retained', 'unknown']),
    })
    .strict(),
]);
/** Domain-only peer input; no SQL, callbacks or physical effects. */
export type ControlWorkerStorageInput = z.infer<typeof ControlWorkerStorageInputSchema>;
/** Closed original domain refusal codes; SQL diagnostics stay private. */
const WorkerStorageRefusalCodeSchema = z.enum([
  'authorization_denied',
  'cross_workspace_forbidden',
  'independent_review_conflict',
  'layout_conflict',
  'not_found',
  'occupied',
  'purge_blocked',
  'revision_conflict',
  'storage_fenced',
]);
/** Only this family's original typed errors may return through the native boundary. */
export const ControlWorkerStorageRefusalSchema = z
  .object({
    operation: z.literal('worker-storage-binding'),
    code: WorkerStorageRefusalCodeSchema,
    message: z.string().min(1).max(256),
    status: z.literal(409),
  })
  .strict();
