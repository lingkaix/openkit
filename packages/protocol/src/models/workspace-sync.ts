import { z } from 'zod';
import { entityIdPattern } from '../common/entity-id.js';
import {
  ArtifactIdSchema,
  DataRootBackupIdSchema,
  DeploymentIdSchema,
  KnowledgeBaseIdSchema,
  RequestIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import { TimestampSchema } from '../common/timestamps.js';

const unsafeRelativePathPattern = /(^|\/)\.\.(\/|$)/;
const absolutePathPattern = /^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\|\/\/)/;

/**
 * Checks whether a workspace path is a safe repository-relative path.
 *
 * @param value Candidate path.
 * @returns True when the path is relative and cannot escape the workspace root.
 */
function isSafeWorkspaceRelativePath(value: string): boolean {
  return (
    !absolutePathPattern.test(value) &&
    !unsafeRelativePathPattern.test(value) &&
    !value.includes('\0')
  );
}

/** Product-safe workspace-relative path. */
export const WorkspaceRelativePathSchema = z.string().min(1).refine(isSafeWorkspaceRelativePath, {
  message: 'path must be relative to the workspace and must not escape it',
});

/** Workspace synchronization strategy selected by NanoCore. */
export const WorkspaceSynchronizationStrategySchema = z.enum(['git', 'filesystem']);

/** Worker backend kind recorded on workspace synchronization records. */
export const WorkspaceSynchronizationBackendKindSchema = z.enum([
  'host',
  'openshell',
  'docker',
  'remote-vm',
  'managed-sandbox',
]);

/** Workspace resource kind used by workspace synchronization records. */
export const WorkspaceSynchronizationResourceKindSchema = z.enum(['git_repository', 'filesystem']);

/** Base or head version marker for a materialized workspace. */
export const WorkspaceVersionRefSchema = z
  .object({
    commit: z.string().min(1).nullable(),
    contentDigest: z.string().min(1).nullable(),
  })
  .strict();

/** Redacted backend summary associated with a workspace input snapshot. */
export const WorkspaceSynchronizationBackendSummarySchema = z
  .object({
    kind: WorkspaceSynchronizationBackendKindSchema,
    label: z.string().min(1),
    capabilitySummary: z.array(z.string().min(1)),
  })
  .strict();

/** Generated file included in a workspace input snapshot. */
export const WorkspaceInputGeneratedFileSchema = z
  .object({
    id: z.string().min(1),
    target: WorkspaceRelativePathSchema,
  })
  .strict();

/** NanoCore-owned record describing the workspace state intended for a worker. */
export const WorkspaceInputSnapshotSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    resourceId: z.string().min(1),
    sourceId: z.string().min(1).optional(),
    resourceKind: WorkspaceSynchronizationResourceKindSchema,
    strategy: WorkspaceSynchronizationStrategySchema,
    pathScope: z.array(WorkspaceRelativePathSchema),
    writableRoots: z.array(WorkspaceRelativePathSchema),
    ignoredPaths: z.array(WorkspaceRelativePathSchema),
    generatedFiles: z.array(WorkspaceInputGeneratedFileSchema),
    base: WorkspaceVersionRefSchema,
    backend: WorkspaceSynchronizationBackendSummarySchema,
    createdAt: TimestampSchema,
  })
  .strict();

/** Product-safe readiness evidence reference for a materialized workspace. */
export const WorkspaceEvidenceRefSchema = z
  .object({
    kind: z.string().min(1),
    ref: z.string().min(1),
  })
  .strict();

/** NanoCore-owned record describing a backend materialization effect. */
export const WorkspaceMaterializationRecordSchema = z
  .object({
    id: z.string().min(1),
    inputSnapshotId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    sourceId: z.string().min(1).optional(),
    backendKind: WorkspaceSynchronizationBackendKindSchema,
    packageSnapshotId: z.string().min(1),
    workerSessionId: z.string().min(1),
    strategy: WorkspaceSynchronizationStrategySchema,
    materializedRootRef: z.string().min(1),
    base: WorkspaceVersionRefSchema,
    policyDigest: z.string().min(1),
    readinessEvidence: z.array(WorkspaceEvidenceRefSchema),
    createdAt: TimestampSchema,
  })
  .strict();

/** Redacted backend transport reference retained for recovery. */
export const BackendWorkspaceTransportRefSchema = z
  .object({
    kind: z.string().min(1),
    ref: z.string().min(1),
  })
  .strict();

/** NanoCore-owned backend workspace handle needed for restart recovery. */
export const BackendWorkspaceHandleSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    materializationRecordId: z.string().min(1),
    backendKind: WorkspaceSynchronizationBackendKindSchema,
    packageSnapshotId: z.string().min(1),
    workerSessionId: z.string().min(1),
    transportRefs: z.array(BackendWorkspaceTransportRefSchema),
    cleanupStatus: z.enum(['pending', 'retained', 'cleaned', 'failed']),
    retention: z.enum(['until-reconciliation', 'retain-for-debug', 'cleanup-requested']),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .strict();

/** Product-safe output reference declared by a worker output manifest. */
export const WorkerOutputRefSchema = z
  .object({
    kind: z.string().min(1),
    ref: z.string().min(1),
    digest: z.string().min(1),
    bytes: z.number().int().nonnegative(),
  })
  .strict();

/** Worker-declared output ignored by NanoCore collection policy. */
export const WorkerIgnoredOutputSchema = z
  .object({
    path: WorkspaceRelativePathSchema,
    reason: z.string().min(1),
  })
  .strict();

/** Status for one changed workspace path. */
export const WorkspaceChangedPathStatusSchema = z.enum([
  'added',
  'modified',
  'deleted',
  'renamed',
  'mode_changed',
]);

/** Product-safe binary review presentation for one changed workspace path. */
export const WorkspaceBinaryReviewPresentationSchema = z
  .object({
    mode: z.literal('artifact-only'),
    reason: z.enum(['binary-path', 'binary-payload-too-large']),
    summary: z.string().min(1),
    digest: z.string().min(1).nullable(),
    mediaType: z.string().min(1).nullable(),
    bytes: z.number().int().nonnegative().nullable(),
  })
  .strict();

/** One path changed by a worker. */
export const WorkspaceChangedPathSchema = z
  .object({
    path: WorkspaceRelativePathSchema,
    oldPath: WorkspaceRelativePathSchema.optional(),
    status: WorkspaceChangedPathStatusSchema,
    binary: z.boolean().default(false),
    size: z.number().int().nonnegative().optional(),
    digest: z.string().min(1).optional(),
    mediaType: z.string().min(1).optional(),
    binaryReview: WorkspaceBinaryReviewPresentationSchema.optional(),
    oldPermissions: z
      .string()
      .regex(/^0[0-7]{3}$/)
      .optional(),
    newPermissions: z
      .string()
      .regex(/^0[0-7]{3}$/)
      .optional(),
  })
  .strict();

/** NanoCore-owned record of the worker's declared workspace outputs before verification. */
export const WorkerOutputManifestSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    materializationRecordId: z.string().min(1),
    inputSnapshotId: z.string().min(1),
    workerSessionId: z.string().min(1),
    backendKind: WorkspaceSynchronizationBackendKindSchema,
    strategy: WorkspaceSynchronizationStrategySchema,
    changedPaths: z.array(WorkspaceChangedPathSchema),
    artifactIds: z.array(ArtifactIdSchema),
    logRefs: z.array(WorkerOutputRefSchema),
    testOutputRefs: z.array(WorkerOutputRefSchema),
    ignoredOutputs: z.array(WorkerIgnoredOutputSchema),
    evidenceRefs: z.array(WorkspaceEvidenceRefSchema),
    collectedAt: TimestampSchema,
  })
  .strict();

/** File-like payload reference produced by a backend transport. */
export const WorkspacePayloadRefSchema = z
  .object({
    ref: z.string().min(1),
    digest: z.string().min(1),
    bytes: z.number().int().nonnegative(),
  })
  .strict();

/** Redaction state for a workspace change set. */
export const WorkspaceChangeSetRedactionSchema = z
  .object({
    status: z.enum(['redacted', 'no-sensitive-content-found']),
    notes: z.array(z.string().min(1)),
  })
  .strict();

/** NanoCore-owned record describing worker-produced workspace changes. */
export const WorkspaceChangeSetSchema = z
  .object({
    id: z.string().min(1),
    materializationRecordId: z.string().min(1),
    inputSnapshotId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    resourceId: z.string().min(1),
    sourceId: z.string().min(1).optional(),
    strategy: WorkspaceSynchronizationStrategySchema,
    base: WorkspaceVersionRefSchema,
    head: WorkspaceVersionRefSchema,
    changedPaths: z.array(WorkspaceChangedPathSchema),
    patch: WorkspacePayloadRefSchema.nullable(),
    bundle: WorkspacePayloadRefSchema.nullable(),
    artifactIds: z.array(ArtifactIdSchema),
    evidenceRefs: z.array(WorkspaceEvidenceRefSchema),
    redaction: WorkspaceChangeSetRedactionSchema,
    createdAt: TimestampSchema,
  })
  .strict();

/** Staging strategy used for human review. */
export const StagedWorkspaceReviewStrategySchema = z.enum(['git_worktree', 'filesystem_staging']);

/** Current review status for a staged workspace change set. */
export const StagedWorkspaceReviewStatusSchema = z.enum([
  'pending',
  'accepted',
  'needs_refinement',
  'rejected',
  'blocked',
]);

/** Durable workspace review decisions accepted by the app-local Action Center workflow. */
export const WorkspaceSyncReviewDecisionSchema = z.enum([
  'accepted',
  'needs_refinement',
  'rejected',
  'blocked',
]);

/** Product-safe reference to staged workspace changes. */
export const StagedWorkspaceReviewStagingRefSchema = z
  .object({
    strategy: StagedWorkspaceReviewStrategySchema,
    ref: z.string().min(1),
    branch: z.string().min(1).nullable().optional(),
  })
  .strict();

/** Summary of a staged diff. */
export const StagedWorkspaceReviewDiffSummarySchema = z
  .object({
    filesChanged: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  })
  .strict();

/** Validation result associated with a staged workspace review. */
export const StagedWorkspaceReviewValidationSchema = z
  .object({
    command: z.string().min(1),
    status: z.enum(['passed', 'failed', 'skipped']),
    ref: z.string().min(1).nullable(),
  })
  .strict();

/** NanoCore-owned review record for staged workspace changes. */
export const StagedWorkspaceReviewSchema = z
  .object({
    id: z.string().min(1),
    changeSetId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    status: StagedWorkspaceReviewStatusSchema,
    staging: StagedWorkspaceReviewStagingRefSchema,
    diffSummary: StagedWorkspaceReviewDiffSummarySchema,
    riskSummary: z.string().min(1),
    validation: z.array(StagedWorkspaceReviewValidationSchema),
    actionCenterRowId: z.string().min(1),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .strict();

/** Product-safe patch payload collected for a workspace synchronization review. */
export const WorkspaceSyncReviewPatchPayloadSchema = z
  .object({
    mediaType: z.literal('text/x-diff'),
    text: z.string(),
    encoding: z.literal('base64').optional(),
    digest: z.string().min(1),
    bytes: z.number().int().nonnegative(),
  })
  .superRefine((value, ctx) => {
    if (value.encoding === 'base64') {
      try {
        if (btoa(atob(value.text)) !== value.text) throw new Error('Noncanonical base64.');
      } catch {
        ctx.addIssue({
          code: 'custom',
          message: 'Patch bytes require canonical base64.',
          path: ['text'],
        });
        return;
      }
    }
  });

/** Returns exact patch bytes; absent encoding denotes the existing UTF-8 text representation. */
export function workspaceSyncReviewPatchBytes(payload: {
  text: string;
  encoding?: 'base64' | undefined;
}): Uint8Array {
  return payload.encoding === 'base64'
    ? Uint8Array.from(atob(payload.text), (character) => character.charCodeAt(0))
    : new TextEncoder().encode(payload.text);
}

/** Planned workspace writes and checks captured before applying an accepted review. */
export const WorkspaceApplyPlanSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    reviewId: z.string().min(1),
    changeSetId: z.string().min(1),
    strategy: WorkspaceSynchronizationStrategySchema,
    approvalState: z.enum(['approved', 'blocked']),
    plannedWrites: z.array(WorkspaceRelativePathSchema),
    baselineChecks: z.array(StagedWorkspaceReviewValidationSchema),
    pathConflicts: z.array(z.string().min(1)),
    binaryRisks: z.array(WorkspaceRelativePathSchema),
    permissionChanges: z.array(WorkspaceRelativePathSchema),
    policyChecks: z.array(StagedWorkspaceReviewValidationSchema),
    createdAt: TimestampSchema,
  })
  .strict();

/** Result of applying a human-accepted workspace synchronization review. */
export const WorkspaceApplyResultSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    reviewId: z.string().min(1),
    changeSetId: z.string().min(1),
    status: z.enum(['applied', 'conflicted', 'blocked']),
    appliedPaths: z.array(WorkspaceRelativePathSchema),
    skippedPaths: z.array(WorkspaceRelativePathSchema),
    conflictRecords: z.array(z.string().min(1)),
    verification: z.array(StagedWorkspaceReviewValidationSchema),
    commitIds: z.array(z.string().min(1)),
    appliedAt: TimestampSchema,
  })
  .strict();

/** Durable restart recovery state for workspace synchronization. */
export const WorkspaceReconciliationRecordSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    triggerReason: z.enum(['restart', 'backend_takeover', 'manual']),
    affectedRecordIds: z.array(z.string().min(1)),
    backendHandleSummary: z.record(z.string(), z.unknown()),
    backendReachability: z
      .object({
        status: z.enum(['reachable', 'unavailable', 'unknown']),
        checkedAt: TimestampSchema,
        detail: z.string().min(1).nullable(),
      })
      .strict(),
    collectedOutputManifestIds: z.array(z.string().min(1)),
    evidenceBundleIds: z.array(z.string().min(1)),
    stateBefore: z.string().min(1),
    stateAfter: z.enum(['recovered', 'requires-human', 'unrecoverable', 'quarantined']),
    quarantineRefs: z.array(WorkspaceRelativePathSchema),
    requiredHumanDecision: z.string().min(1).nullable(),
    retentionDecision: z.enum(['retain-backend', 'teardown-backend', 'not-applicable']),
    startedAt: TimestampSchema,
    finishedAt: TimestampSchema.nullable(),
  })
  .strict();

/** Human recovery decisions accepted for a requires-human reconciliation record. */
export const WorkspaceRecoveryDecisionSchema = z.enum([
  'resume_collection',
  'stage_verified',
  'quarantine',
  'abandon',
]);

/** Durable quarantine record isolating invalid workspace synchronization material. */
export const WorkspaceQuarantineRecordSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    lifecycleRecordIds: z.array(z.string().min(1)),
    failureKind: z.enum([
      'digest_mismatch',
      'lineage_mismatch',
      'path_violation',
      'schema_failure',
    ]),
    storageRef: WorkspaceRelativePathSchema,
    retentionClass: z.enum(['restricted-evidence', 'workspace-audit', 'legal-hold']),
    requiredHumanDecision: z.string().min(1).nullable(),
    resolution: z.enum(['pending', 'released_to_review', 'discarded', 'retained']),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    resolvedAt: TimestampSchema.nullable(),
  })
  .strict();

/** Public App API item joining one workspace review with its change set and backing artifact. */
export const WorkspaceSyncReviewItemSchema = z
  .object({
    artifactId: ArtifactIdSchema,
    changeSet: WorkspaceChangeSetSchema,
    patchPayload: WorkspaceSyncReviewPatchPayloadSchema.nullable(),
    review: StagedWorkspaceReviewSchema,
  })
  .strict();

// Retained observations normalize to the exact producer core; apply instructions keep their producer schemas.
const WorkspaceVersionRefReaderSchema = WorkspaceVersionRefSchema.strip();
const WorkspaceEvidenceRefReaderSchema = WorkspaceEvidenceRefSchema.strip();
const WorkspaceChangedPathReaderSchema = WorkspaceChangedPathSchema.safeExtend({
  binaryReview: WorkspaceBinaryReviewPresentationSchema.strip().optional(),
}).strip();

/** Consumed retained input snapshot; unknown descriptive fields never reach materialization. */
export const WorkspaceInputSnapshotReaderSchema = WorkspaceInputSnapshotSchema.safeExtend({
  base: WorkspaceVersionRefReaderSchema,
  backend: WorkspaceSynchronizationBackendSummarySchema.strip(),
  generatedFiles: z.array(WorkspaceInputGeneratedFileSchema.strip()),
}).strip();

/** Consumed retained materialization fact, with immutable package and backend lineage intact. */
export const WorkspaceMaterializationRecordReaderSchema =
  WorkspaceMaterializationRecordSchema.safeExtend({
    base: WorkspaceVersionRefReaderSchema,
    readinessEvidence: z.array(WorkspaceEvidenceRefReaderSchema),
  }).strip();

/** Consumed retained backend handle; this observation grants no attachment authority. */
export const BackendWorkspaceHandleReaderSchema = BackendWorkspaceHandleSchema.safeExtend({
  transportRefs: z.array(BackendWorkspaceTransportRefSchema.strip()),
}).strip();

/** Consumed retained output observations, excluding unrecognized descriptive content. */
export const WorkerOutputManifestReaderSchema = WorkerOutputManifestSchema.safeExtend({
  changedPaths: z.array(WorkspaceChangedPathReaderSchema),
  logRefs: z.array(WorkerOutputRefSchema.strip()),
  testOutputRefs: z.array(WorkerOutputRefSchema.strip()),
  ignoredOutputs: z.array(WorkerIgnoredOutputSchema.strip()),
  evidenceRefs: z.array(WorkspaceEvidenceRefReaderSchema),
}).strip();

/** Consumed retained change set; original patch bytes and their digests stay separate. */
export const WorkspaceChangeSetReaderSchema = WorkspaceChangeSetSchema.safeExtend({
  base: WorkspaceVersionRefReaderSchema,
  head: WorkspaceVersionRefReaderSchema,
  changedPaths: z.array(WorkspaceChangedPathReaderSchema),
  patch: WorkspacePayloadRefSchema.strip().nullable(),
  bundle: WorkspacePayloadRefSchema.strip().nullable(),
  evidenceRefs: z.array(WorkspaceEvidenceRefReaderSchema),
  redaction: WorkspaceChangeSetRedactionSchema.strip(),
}).strip();

/** Consumed retained review; exact review decisions remain separate instructions. */
export const StagedWorkspaceReviewReaderSchema = StagedWorkspaceReviewSchema.safeExtend({
  staging: StagedWorkspaceReviewStagingRefSchema.strip(),
  diffSummary: StagedWorkspaceReviewDiffSummarySchema.strip(),
  validation: z.array(StagedWorkspaceReviewValidationSchema.strip()),
}).strip();

/** Consumed retained apply result; verification observations normalize while conflict strings stay validated. */
export const WorkspaceApplyResultReaderSchema = WorkspaceApplyResultSchema.safeExtend({
  verification: z.array(StagedWorkspaceReviewValidationSchema.strip()),
}).strip();

/** Consumed retained reconciliation observations; recovery decisions keep their exact instruction schema. */
export const WorkspaceReconciliationRecordReaderSchema =
  WorkspaceReconciliationRecordSchema.safeExtend({
    backendReachability: WorkspaceReconciliationRecordSchema.shape.backendReachability.strip(),
  }).strip();

/** Materialized workspace root projection captured for worker sessions. */
export const MaterializedWorkspaceRootSchema = z.discriminatedUnion('sourceKind', [
  z
    .object({
      id: z.string().min(1),
      sourceKind: z.enum(['host-dir', 'materialized-dir']),
      sourcePath: z.string().min(1),
      sourceCommit: z
        .string()
        .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
        .optional(),
      workerPath: z.string().min(1),
      access: z.enum(['read-only', 'read-write']),
    })
    .strict(),
  z
    .object({
      id: z.string().min(1),
      sourceKind: z.literal('remote-git'),
      sourceCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
      workerPath: z.string().min(1),
      access: z.enum(['read-only', 'read-write']),
    })
    .strict(),
]);

/** Existing operational backup identity; allocation remains with the capture caller. */
export const WorkspaceBackupIdSchema = z.string().regex(entityIdPattern('wsbak'));

/** Existing capture or target-admission owner, never a server filesystem selector. */
export const WorkspaceSnapshotSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('capture'), backupId: WorkspaceBackupIdSchema }),
  z.strictObject({ kind: z.literal('admission'), requestId: RequestIdSchema }),
]);

const snapshotText = z.string().min(1);
const snapshotCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const snapshotDigest = z.string().regex(/^sha256:[0-9a-f]{64}(?![\s\S])/);

/** Operator-pinned Ed25519 SPKI key and original MOVE target request, not a deployment PKI. */
export const WorkspaceMoveTargetSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  requestId: RequestIdSchema,
  publicKey: z.string().regex(/^[A-Za-z0-9+/]{59}=$/),
});

/** Detached proof signed only after the target reads its original committed W1 receipt. */
export const WorkspaceMoveW1ReceiptSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  requestId: RequestIdSchema,
  workspaceId: WorkspaceIdSchema,
  manifestDigest: snapshotDigest,
  generation: z.literal(1),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});

/** Comparison of the restored and replaced Knowledge Scope Schemas (versions, digests, and state only). */
export const WorkspaceRestoreKnowledgeSchemaChangeSchema = z.strictObject({
  status: z.enum(['unchanged', 'changed', 'live_unreadable']),
  restoredSchemaVersion: snapshotText.nullable(),
  restoredSchemaDigest: snapshotDigest.nullable(),
  replacedSchemaVersion: snapshotText.nullable(),
  replacedSchemaDigest: snapshotDigest.nullable(),
});

/** Path-free report projection; original operational bundle verification stays with its owner. */
export const WorkspaceSnapshotReportSchema = z.strictObject({
  command: z.enum([
    'capture',
    'verify',
    'restore',
    'move-out',
    'move-in',
    'inspect',
    'finish',
    'abandon',
    'reactivate',
  ]),
  // The existing CLI's "imported" disposition denotes operational MOVE-in, not portable import.
  disposition: z.enum([
    'sealed',
    'prepared',
    'verified',
    'restored',
    'moved-out',
    'imported',
    'reactivated',
    'abandoned',
    'pending',
    'quarantined',
  ]),
  workspaceId: WorkspaceIdSchema,
  currentRevision: snapshotCount.optional(),
  selection: WorkspaceSnapshotSelectionSchema.optional(),
  moveTarget: WorkspaceMoveTargetSchema.optional(),
  targetW1Receipt: WorkspaceMoveW1ReceiptSchema.optional(),
  capture: z
    .strictObject({
      workspaceId: WorkspaceIdSchema,
      backupId: WorkspaceBackupIdSchema,
      sourceDeploymentId: DeploymentIdSchema,
      knowledgeBaseIds: z.array(KnowledgeBaseIdSchema),
      capturedRevision: snapshotCount,
      manifestDigest: snapshotDigest,
      fileCount: snapshotCount,
      totalBytes: snapshotCount,
      coverage: z.strictObject({
        includedAuthorities: z.array(snapshotText),
        snapshotRoots: z.array(snapshotText),
        omittedProjections: z.array(snapshotText),
        omittedVolumes: z.array(snapshotText),
        externalDependencies: z.array(
          z.strictObject({
            kind: z.enum([
              'vault',
              'worker-volume',
              'native-session',
              'server-knowledge',
              'external-source',
              'agent',
              'configuration',
              'catalog',
              'repository',
              'mount',
            ]),
            reference: snapshotText,
            availability: z.enum(['available', 'unavailable', 'omitted']),
          })
        ),
        lostWorkerFiles: z
          .array(
            z.strictObject({
              turnId: TurnIdSchema,
              path: snapshotText,
              state: z.enum(['missing', 'damaged']),
            })
          )
          .describe(
            'Files that Core kept of the finished work of a Worker, and that were already lost when the backup was made. A restore does not bring them back.'
          ),
      }),
      source: z
        .discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('live-workspace') }),
          z.strictObject({ kind: z.literal('stopped-data-root') }),
          z.strictObject({
            kind: z.literal('data-root-backup'),
            dataRootBackupId: DataRootBackupIdSchema,
            consistency: z.enum(['clean', 'crash-consistent']),
          }),
        ])
        .optional(),
      interruptedTurnIds: z.array(TurnIdSchema),
      unknownEffectTurnIds: z.array(TurnIdSchema),
      knowledgeSchemaChange: WorkspaceRestoreKnowledgeSchemaChangeSchema.optional(),
    })
    .optional(),
  droppedSourceMemberIds: z.array(UserIdSchema),
  restrictedRecovery: z.union([
    z.literal(false),
    z.strictObject({
      backupId: WorkspaceBackupIdSchema,
      captureStartedAt: z.iso.datetime(),
      lossDetectedAt: z.iso.datetime(),
    }),
  ]),
  nextAction: z.enum(['none', 'inspect', 'finish', 'abandon', 'reactivate']),
});

/** Product-safe workspace-relative path. */
export type WorkspaceRelativePath = z.infer<typeof WorkspaceRelativePathSchema>;
/** Workspace synchronization strategy selected by NanoCore. */
export type WorkspaceSynchronizationStrategy = z.infer<
  typeof WorkspaceSynchronizationStrategySchema
>;
/** Worker backend kind recorded on workspace synchronization records. */
export type WorkspaceSynchronizationBackendKind = z.infer<
  typeof WorkspaceSynchronizationBackendKindSchema
>;
/** Workspace resource kind used by workspace synchronization records. */
export type WorkspaceSynchronizationResourceKind = z.infer<
  typeof WorkspaceSynchronizationResourceKindSchema
>;
/** NanoCore-owned record describing the workspace state intended for a worker. */
export type WorkspaceInputSnapshot = z.infer<typeof WorkspaceInputSnapshotSchema>;
/** NanoCore-owned record describing a backend materialization effect. */
export type WorkspaceMaterializationRecord = z.infer<typeof WorkspaceMaterializationRecordSchema>;
/** NanoCore-owned backend workspace handle needed for restart recovery. */
export type BackendWorkspaceHandle = z.infer<typeof BackendWorkspaceHandleSchema>;
/** Product-safe output reference declared by a worker output manifest. */
export type WorkerOutputRef = z.infer<typeof WorkerOutputRefSchema>;
/** Worker-declared output ignored by NanoCore collection policy. */
export type WorkerIgnoredOutput = z.infer<typeof WorkerIgnoredOutputSchema>;
/** Product-safe binary review presentation for one changed workspace path. */
export type WorkspaceBinaryReviewPresentation = z.infer<
  typeof WorkspaceBinaryReviewPresentationSchema
>;
/** One path changed by a worker. */
export type WorkspaceChangedPath = z.infer<typeof WorkspaceChangedPathSchema>;
/** NanoCore-owned record of the worker's declared workspace outputs before verification. */
export type WorkerOutputManifest = z.infer<typeof WorkerOutputManifestSchema>;
/** NanoCore-owned record describing worker-produced workspace changes. */
export type WorkspaceChangeSet = z.infer<typeof WorkspaceChangeSetSchema>;
/** NanoCore-owned review record for staged workspace changes. */
export type StagedWorkspaceReview = z.infer<typeof StagedWorkspaceReviewSchema>;
/** Current review status for a staged workspace change set. */
export type StagedWorkspaceReviewStatus = z.infer<typeof StagedWorkspaceReviewStatusSchema>;
/** Durable workspace review decisions accepted by the app-local Action Center workflow. */
export type WorkspaceSyncReviewDecision = z.infer<typeof WorkspaceSyncReviewDecisionSchema>;
/** Human recovery decisions accepted for a requires-human reconciliation record. */
export type WorkspaceRecoveryDecision = z.infer<typeof WorkspaceRecoveryDecisionSchema>;
/** Product-safe patch payload collected for a workspace synchronization review. */
export type WorkspaceSyncReviewPatchPayload = z.infer<typeof WorkspaceSyncReviewPatchPayloadSchema>;
/** Planned workspace writes and checks captured before applying an accepted review. */
export type WorkspaceApplyPlan = z.infer<typeof WorkspaceApplyPlanSchema>;
/** Result of applying a human-accepted workspace synchronization review. */
export type WorkspaceApplyResult = z.infer<typeof WorkspaceApplyResultSchema>;
/** Durable restart recovery state for workspace synchronization. */
export type WorkspaceReconciliationRecord = z.infer<typeof WorkspaceReconciliationRecordSchema>;
/** Durable quarantine record isolating invalid workspace synchronization material. */
export type WorkspaceQuarantineRecord = z.infer<typeof WorkspaceQuarantineRecordSchema>;
/** Public item joining one workspace sync review with its parsed change set. */
export type WorkspaceSyncReviewItem = z.infer<typeof WorkspaceSyncReviewItemSchema>;
/** Materialized workspace root projection captured for worker sessions. */
export type MaterializedWorkspaceRoot = z.infer<typeof MaterializedWorkspaceRootSchema>;
/** Comparison of the restored and replaced Knowledge Scope Schemas in a Workspace restore report. */
export type WorkspaceRestoreKnowledgeSchemaChange = z.infer<
  typeof WorkspaceRestoreKnowledgeSchemaChangeSchema
>;
/** Path-free workspace snapshot report projection. */
export type WorkspaceSnapshotReport = z.infer<typeof WorkspaceSnapshotReportSchema>;
