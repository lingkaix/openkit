import { z } from 'zod';
import {
  ExecutionAttemptIdSchema,
  LaunchIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkerStorageTargetIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import { TimestampSchema } from '../common/timestamps.js';
import {
  WorkspaceDeletionPhaseSchema,
  WorkspaceRegistryStatusSchema,
} from './workspace-membership.js';

/** Response payload returned after retrying one interrupted worker checkpoint. */
export const RetryInterruptedWorkerCheckpointResponseSchema = z.object({
  outcome: z.literal('released_for_retry'),
  turnId: TurnIdSchema,
});

/** Stable result returned after releasing one authoritatively interrupted worker attempt. */
export type RetryInterruptedWorkerCheckpointResponse = z.infer<
  typeof RetryInterruptedWorkerCheckpointResponseSchema
>;

/** Maximum outward runtime activity entries projected for one Turn. */
export const THREAD_RUNTIME_ACTIVITY_MAX_ENTRIES = 50;

/** Maximum outward text characters per activity entry; retained bodies remain complete. */
export const THREAD_RUNTIME_ACTIVITY_MAX_TEXT_CHARACTERS = 1000;

/** Maximum aggregate item count for the administrator cleanup observation. */
export const ADMINISTRATOR_CLEANUP_MAX_ENTRIES = 100;
/** Inclusive UTF-8 byte ceiling for the complete normalized JSON response. */
export const ADMINISTRATOR_CLEANUP_MAX_BYTES = 262144;

/** Stable source order, including sources with no available observations. */
export const ADMINISTRATOR_CLEANUP_SOURCES = [
  'workspace-deletion',
  'workspace-registry',
  'execution-attempt',
  'backend-session',
  'harness-handle',
  'sandbox-runtime',
  'worker-storage',
] as const;

/** Closed first-slice source vocabulary; no filesystem discovery source is implied. */
export const AdministratorCleanupSourceSchema = z.enum(ADMINISTRATOR_CLEANUP_SOURCES);
/** Existing canonical source represented by an administrator cleanup observation. */
export type AdministratorCleanupSource = z.infer<typeof AdministratorCleanupSourceSchema>;

/** Governing record owner for each source; these paths confer no mutation authority. */
export const ADMINISTRATOR_CLEANUP_SOURCE_OWNERS = {
  'workspace-deletion': 'docs/specs/20260715-multi_user_workspace_system.md',
  'workspace-registry': 'docs/specs/20260715-multi_user_workspace_system.md',
  'execution-attempt': 'docs/specs/20260703-durable_scheduler_design.md',
  'backend-session': 'docs/specs/20260802-nanohost_runtime_and_transport.md',
  'harness-handle': 'docs/specs/20260802-nanohost_runtime_and_transport.md',
  'sandbox-runtime': 'docs/specs/20260802-nanohost_runtime_and_transport.md',
  'worker-storage': 'docs/specs/20260910-persistent_worker_volumes.md',
} as const;

const opaqueId = z.string().min(1);
const timestamp = TimestampSchema.datetime({ offset: true });
const unknownEvidence = z.object({
  kind: z.literal('unknown'),
  reason: z.enum(['missing', 'stale', 'contradictory', 'unavailable']),
});
const physicalEpochRelation = z.enum(['same', 'different', 'unknown']);

function cleanupItemSchema<
  const Source extends AdministratorCleanupSource,
  Target extends z.ZodRawShape,
  State extends z.ZodRawShape,
>(source: Source, targetShape: Target, stateShape: State) {
  const target = z.object(targetShape);
  const state = z.object(stateShape);
  const sourceOwner = z.literal(ADMINISTRATOR_CLEANUP_SOURCE_OWNERS[source]);
  return z
    .object({
      source: z.literal(source),
      sourceOwner,
      target,
      state,
      sourceUpdatedAt: timestamp.nullable(),
      observedAt: timestamp,
      evidence: z.discriminatedUnion('kind', [
        unknownEvidence,
        z.object({
          kind: z.literal('recorded'),
          recordedAt: timestamp,
          reference: target,
        }),
      ]),
      nextInspection: z.object({
        kind: z.literal('source-record'),
        sourceOwner,
        target,
      }),
    })
    .superRefine((item, context) => {
      const identity = JSON.stringify(item.target);
      if (JSON.stringify(item.nextInspection.target) !== identity) {
        context.addIssue({
          code: 'custom',
          path: ['nextInspection', 'target'],
          message: 'Inspection must address this exact source record.',
        });
      }
      if (
        item.evidence.kind === 'recorded' &&
        JSON.stringify(item.evidence.reference) !== identity
      ) {
        context.addIssue({
          code: 'custom',
          path: ['evidence', 'reference'],
          message: 'Evidence must reference this exact source record.',
        });
      }
    });
}

/** Registry-owned quarantine/retirement metadata, never a content inventory or physical-cleanup proof. */
export const AdministratorCleanupWorkspaceRegistryItemSchema = cleanupItemSchema(
  'workspace-registry',
  { kind: z.literal('workspace-registry'), workspaceId: WorkspaceIdSchema },
  {
    registryStatus: WorkspaceRegistryStatusSchema,
    registryRevision: z.number().int().positive(),
    quarantineCheck: z.enum(['layout', 'database', 'records', 'recovery']).nullable(),
    retirement: z
      .object({ dataRetained: z.literal(true), storageReclaimed: z.literal(false) })
      .nullable(),
  }
);

/** Current deletion-request facts, without staging paths, export bytes or cleanup inference. */
export const AdministratorCleanupWorkspaceDeletionItemSchema = cleanupItemSchema(
  'workspace-deletion',
  {
    kind: z.literal('workspace-deletion'),
    workspaceId: WorkspaceIdSchema,
    requestId: opaqueId,
  },
  {
    phase: WorkspaceDeletionPhaseSchema,
    retainedStaging: z.boolean(),
    cleanedAt: timestamp.nullable(),
  }
);

/** One scope that an abandonment frees, and what never arrived for it. */
export const AttemptAbandonmentScopeSchema = z
  .object({
    scopeRef: z.string().min(1).max(512),
    missingHandoffRefs: z.array(z.string().min(1).max(512)).max(4),
  })
  .strict();

/** What an administrator has to name to abandon one attempt in its current state. */
export const AttemptAbandonmentSchema = z.object({
  expectedRevision: z.number().int().positive().safe(),
  scopes: z.array(AttemptAbandonmentScopeSchema).min(1).max(5),
  /** Physical claims. They stay held after the abandonment, until the Host proves their end. */
  remainingScopeRefs: z.array(z.string().min(1).max(512)).max(5),
});

/** Attempt coordination facts; closed product work does not establish physical cleanup. */
export const AdministratorCleanupExecutionAttemptItemSchema = cleanupItemSchema(
  'execution-attempt',
  {
    kind: z.literal('execution-attempt'),
    attemptId: ExecutionAttemptIdSchema,
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    launchId: LaunchIdSchema.nullable(),
  },
  {
    phase: z.enum(['open', 'closing', 'closed']),
    disposition: z.enum(['not_accepted', 'accepted', 'unknown']),
  }
).safeExtend({
  /** Present only for an attempt that is closing, when Core can read everything that it holds. */
  abandonment: AttemptAbandonmentSchema.optional(),
});

/** Backend-owned cleanup and handoff observations, excluding native handles and Epoch values. */
export const AdministratorCleanupBackendSessionItemSchema = cleanupItemSchema(
  'backend-session',
  {
    kind: z.literal('backend-session'),
    attemptId: ExecutionAttemptIdSchema,
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    launchId: LaunchIdSchema,
  },
  {
    state: z.enum([
      'materializing',
      'materialized',
      'launching',
      'cleanup-pending',
      'cleanup-failed',
      'physical-cleaned',
      'cleaned',
    ]),
    workspaceHandoffState: z.enum(['pending', 'complete']),
    physicalCleanedAt: timestamp.nullable(),
    physicalEpochRelation,
  }
);

/** Harness handle occupancy and cleanup observations, excluding restricted native state. */
export const AdministratorCleanupHarnessHandleItemSchema = cleanupItemSchema(
  'harness-handle',
  {
    kind: z.literal('harness-handle'),
    harnessHandleId: opaqueId,
    launchId: LaunchIdSchema,
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
  },
  {
    participantState: z.enum(['claimed', 'closing']).nullable(),
    turnOccupied: z.boolean(),
    cleanupState: z.enum(['clean', 'pending', 'unknown']),
  }
);

/** Existing Sandbox record states; an Epoch comparison alone grants no replacement authority. */
export const AdministratorCleanupSandboxRuntimeItemSchema = cleanupItemSchema(
  'sandbox-runtime',
  {
    kind: z.literal('sandbox-runtime'),
    sandboxRuntimeId: opaqueId,
    runtimeTargetId: opaqueId,
  },
  {
    lifecycleState: z.enum(['allocating', 'open', 'closing', 'lost', 'stopped', 'failed']),
    healthState: z.enum(['allocating', 'ready', 'unknown']),
    drainState: z.enum(['accepting', 'draining']),
    cleanupState: z.enum(['clean', 'unknown']),
    physicalEpochRelation,
  }
);

/** Retained-storage state and revision, without paths, contributors or volume internals. */
export const AdministratorCleanupWorkerStorageItemSchema = cleanupItemSchema(
  'worker-storage',
  {
    kind: z.literal('worker-storage'),
    storageRef: WorkerStorageTargetIdSchema,
    workspaceId: WorkspaceIdSchema,
    runtimeTargetId: opaqueId,
  },
  {
    state: z.enum(['idle', 'reserved', 'attached', 'unknown', 'purge-pending', 'purged']),
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    purgedAt: timestamp.nullable(),
  }
);

/** The declared source branches; descriptive additions are removed at each object boundary. */
export const AdministratorCleanupItemSchema = z.discriminatedUnion('source', [
  AdministratorCleanupWorkspaceDeletionItemSchema,
  AdministratorCleanupWorkspaceRegistryItemSchema,
  AdministratorCleanupExecutionAttemptItemSchema,
  AdministratorCleanupBackendSessionItemSchema,
  AdministratorCleanupHarnessHandleItemSchema,
  AdministratorCleanupSandboxRuntimeItemSchema,
  AdministratorCleanupWorkerStorageItemSchema,
]);

/** Safe projection of one canonical Workspace deletion request. */
export type AdministratorCleanupWorkspaceDeletionItem = z.infer<
  typeof AdministratorCleanupWorkspaceDeletionItemSchema
>;
/** Safe projection of one scheduler execution attempt. */
export type AdministratorCleanupExecutionAttemptItem = z.infer<
  typeof AdministratorCleanupExecutionAttemptItemSchema
>;
/** What an administrator has to name to abandon one attempt in its current state. */
export type AttemptAbandonment = z.infer<typeof AttemptAbandonmentSchema>;
/** Safe projection of one backend cleanup anchor. */
export type AdministratorCleanupBackendSessionItem = z.infer<
  typeof AdministratorCleanupBackendSessionItemSchema
>;
/** Safe projection of one Harness handle. */
export type AdministratorCleanupHarnessHandleItem = z.infer<
  typeof AdministratorCleanupHarnessHandleItemSchema
>;
/** Safe projection of one Sandbox runtime record. */
export type AdministratorCleanupSandboxRuntimeItem = z.infer<
  typeof AdministratorCleanupSandboxRuntimeItemSchema
>;
/** Safe projection of one retained Worker storage binding. */
export type AdministratorCleanupWorkerStorageItem = z.infer<
  typeof AdministratorCleanupWorkerStorageItemSchema
>;
/** Exact source-discriminated cleanup observation. */
export type AdministratorCleanupItem = z.infer<typeof AdministratorCleanupItemSchema>;
/** The five Core runtime branches supplied by the runtime cleanup reader. */
export type AdministratorCleanupRuntimeItem = Exclude<
  AdministratorCleanupItem,
  { source: 'workspace-deletion' | 'workspace-registry' }
>;
