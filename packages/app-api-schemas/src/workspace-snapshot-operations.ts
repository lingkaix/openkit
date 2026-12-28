import {
  DeploymentIdSchema,
  RequestIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  WorkspaceBackupIdSchema,
  WorkspaceMoveTargetSchema,
  WorkspaceMoveW1ReceiptSchema,
  WorkspaceRestoreKnowledgeSchemaChangeSchema,
  WorkspaceRestoreVaultSchema,
  WorkspaceSnapshotReportSchema,
  WorkspaceSnapshotSelectionSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

const sha256Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const localBackup = { workspaceId: WorkspaceIdSchema, backupId: WorkspaceBackupIdSchema };

/** Canonical reviewed restore choice bound into the existing command request hash (excludes elapsed age). */
export const WorkspaceRestoreCanonicalChoiceSchema = z.strictObject({
  scope: z.literal('workspace'),
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  sourceManifestDigest: sha256Digest,
  backupCapturedAt: z.iso.datetime(),
  targetGeneration: z.number().int().positive(),
  targetRegistryRevision: z.number().int().positive(),
  predecessorStatus: z.enum(['sound', 'damaged']),
  lossesDigest: sha256Digest,
  accessChangesDigest: sha256Digest,
  unknownsDigest: sha256Digest,
  resetsDigest: sha256Digest,
});
export type WorkspaceRestoreCanonicalChoice = z.infer<typeof WorkspaceRestoreCanonicalChoiceSchema>;

/** Exact restore attempt identity required for recovery mutations and exact inspection. */
export const WorkspaceRestoreAttemptSelectionSchema = z.strictObject({
  kind: z.literal('attempt'),
  restoreOriginalKey: z.string().min(1),
  w7Revision: z.number().int().positive(),
});
export type WorkspaceRestoreAttemptSelection = z.infer<
  typeof WorkspaceRestoreAttemptSelectionSchema
>;

/** Read-only lookup selector for `workspace.recovery-inspect`: exact attempt or unambiguous admission/capture. */
export const WorkspaceRestoreLookupSelectionSchema = z.union([
  WorkspaceRestoreAttemptSelectionSchema,
  WorkspaceSnapshotSelectionSchema,
]);
export type WorkspaceRestoreLookupSelection = z.infer<typeof WorkspaceRestoreLookupSelectionSchema>;

const WorkspaceRestoreMemberLabelSchema = z.strictObject({
  userId: UserIdSchema,
  displayName: z.string().min(1),
});

export const WorkspaceRestoreCandidateSummarySchema = z.strictObject({
  backupId: WorkspaceBackupIdSchema,
  kind: z.enum(['daily', 'manual', 'preservation']),
  purpose: z.enum(['backup', 'preservation']),
  capturedAt: z.iso.datetime(),
  capturedRevision: z.number().int().nonnegative(),
  manifestDigest: sha256Digest,
  ageLabel: z.string().min(1),
  verified: z.literal(true),
  lostWorkerFiles: z.number().int().nonnegative(),
});
export type WorkspaceRestoreCandidateSummary = z.infer<
  typeof WorkspaceRestoreCandidateSummarySchema
>;

export const WorkspaceRestoreBlockerSchema = z.strictObject({
  code: z.enum([
    'workspace_not_found',
    'workspace_not_archived',
    'workspace_delete_pending',
    'restore_in_progress',
    'legal_hold_active',
    'running_work_active',
    'backup_not_restorable',
    'backup_unreadable',
    'owner_not_active_in_captured_membership',
    'owner_inactive_on_server',
    'access_reference_invalid',
    'live_damage_unaccepted',
    'damage_inspection_failed',
    'saved_secrets_unknown',
  ]),
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type WorkspaceRestoreBlocker = z.infer<typeof WorkspaceRestoreBlockerSchema>;

export const WorkspaceRestoreNamedChangeSchema = z.strictObject({
  kind: z.enum([
    'conversation',
    'restricted-conversation',
    'knowledge-page',
    'knowledge-mask',
    'file',
    'material',
    'app-data',
    'settings',
    'schedule',
    'vault-secrets',
  ]),
  change: z.enum([
    'returns',
    'reverts',
    'lost',
    'equal-length-edit-lost',
    'mask-lost',
    'mask-restored',
  ]),
  label: z.string().min(1),
  itemId: z.string().min(1).optional(),
});
export type WorkspaceRestoreNamedChange = z.infer<typeof WorkspaceRestoreNamedChangeSchema>;

export const WorkspaceRestorePreviewComparisonSchema = z.strictObject({
  backup: z.strictObject({
    backupId: WorkspaceBackupIdSchema,
    kind: z.enum(['daily', 'manual', 'preservation']),
    purpose: z.enum(['backup', 'preservation', 'move', 'final']),
    capturedAt: z.iso.datetime(),
    capturedRevision: z.number().int().nonnegative(),
    sourceDeploymentId: DeploymentIdSchema,
    manifestDigest: sha256Digest,
    ageLabel: z.string().min(1),
    verified: z.boolean(),
    asFound: z.boolean(),
  }),
  live: z.strictObject({
    lifecycleState: z.string().min(1),
    status: z.string().min(1),
    ownerUserId: UserIdSchema,
    generation: z.number().int().positive().nullable(),
    registryRevision: z.number().int().nonnegative(),
    readable: z.boolean(),
  }),
  comesBack: z.array(WorkspaceRestoreNamedChangeSchema),
  willBeLost: z.array(WorkspaceRestoreNamedChangeSchema),
  access: z.strictObject({
    valid: z.boolean(),
    ownerUserId: UserIdSchema.nullable(),
    ownerDisplayName: z.string().min(1).nullable(),
    ownerActiveInCapturedMembership: z.boolean(),
    ownerActiveOnServer: z.boolean(),
    resultingMembers: z.array(WorkspaceRestoreMemberLabelSchema),
    gainedMembers: z.array(WorkspaceRestoreMemberLabelSchema).nullable(),
    lostMembers: z.array(WorkspaceRestoreMemberLabelSchema).nullable(),
    droppedInactiveServerUsers: z.array(WorkspaceRestoreMemberLabelSchema),
    pendingInvitationCount: z.number().int().nonnegative(),
    policyChanged: z.union([z.boolean(), z.literal('unknown')]),
    lostLaterMaskPageIds: z.array(z.string().min(1)).nullable(),
    restoredMaskPageIds: z.array(z.string().min(1)).nullable(),
  }),
  notInCopy: z.strictObject({
    omittedVolumes: z.array(z.string().min(1)),
    omittedProjections: z.array(z.string().min(1)),
    lostWorkerFiles: z.array(
      z.strictObject({
        turnId: TurnIdSchema,
        path: z.string().min(1),
        state: z.enum(['missing', 'damaged']),
      })
    ),
    externalDependencies: z.array(
      z.strictObject({
        kind: z.enum(['vault', 'worker-volume', 'channels']),
        reference: z.string().min(1),
        availability: z.enum(['encrypted-without-key', 'omitted', 'excluded']),
      })
    ),
  }),
  unknowns: z.array(z.string().min(1)),
  resets: z.strictObject({
    stage: z.enum(['planned', 'proved']),
    schedules: z.strictObject({
      status: z.enum(['planned', 'proved', 'unknown']),
      activeScheduleIdsToPause: z.array(z.string().min(1)),
    }),
    inFlightWork: z.strictObject({
      status: z.enum(['planned', 'proved', 'unknown']),
      interruptedTurnIds: z.array(z.string().min(1)),
      unknownEffectTurnIds: z.array(z.string().min(1)),
      unknownEffectsNote: z.string().min(1),
    }),
    toolsAndConnectors: z.strictObject({
      status: z.enum(['planned', 'proved', 'unknown']),
      targetsToDisable: z.array(
        z.strictObject({
          targetKind: z.enum(['mcp', 'connector']),
          targetId: z.string().min(1),
          hasPersonActions: z.boolean(),
        })
      ),
    }),
    vaultGrants: z.strictObject({
      status: z.enum(['planned', 'proved', 'unknown']),
      activeGrantCountToEnd: z.number().int().nonnegative().nullable(),
      requiresOwnerReview: z.boolean(),
      unknownSince: z.iso.datetime().nullable(),
    }),
    channelRefusal: z.strictObject({
      status: z.enum(['planned', 'proved', 'unknown']),
      sourceRefused: z.union([z.boolean(), z.literal('unknown')]),
      liveRefused: z.union([z.boolean(), z.literal('unknown')]),
      effectiveRefused: z.boolean(),
      addedRefusal: z.boolean(),
      reconnectRequiresPerson: z.literal(true),
    }),
  }),
  kept: z.strictObject({
    kind: z.enum(['backup', 'sealed_damaged_original', 'unknown']),
    damageDigest: sha256Digest.nullable(),
    failedChecks: z.array(z.string().min(1)),
    requiresDamageAcceptance: z.boolean(),
    damageAcceptanceLabel: z.string().min(1).nullable(),
  }),
  blockers: z.array(WorkspaceRestoreBlockerSchema),
  canRestore: z.boolean(),
  canonicalChoice: WorkspaceRestoreCanonicalChoiceSchema.nullable(),
  presentation: z.strictObject({
    header: z.string().min(1),
    comesBack: z.string().min(1),
    willBeLost: z.string().min(1),
    whoCanSeeIt: z.string().min(1),
    notInThisCopy: z.string().min(1).nullable(),
    notKnown: z.string().min(1).nullable(),
    willBeReset: z.string().min(1),
    kept: z.string().min(1),
    savedSecrets: z.string().min(1).nullable(),
    damageConfirmationPrompt: z.string().min(1).nullable(),
    cancelButtonLabel: z.literal('Cancel'),
    confirmButtonLabel: z.string().min(1),
  }),
});
export type WorkspaceRestorePreviewComparison = z.infer<
  typeof WorkspaceRestorePreviewComparisonSchema
>;

/** Read-only restore preview returned by `workspace.backup-restore-preview`. */
export const WorkspaceRestorePreviewSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  workspaceName: z.string().min(1),
  candidates: z.strictObject({
    restorable: z.array(WorkspaceRestoreCandidateSummarySchema),
    nonRestorableBackupIds: z.array(z.string().min(1)),
    unreadableBackupIds: z.array(z.string().min(1)),
  }),
  selected: WorkspaceRestorePreviewComparisonSchema.nullable(),
});
export type WorkspaceRestorePreview = z.infer<typeof WorkspaceRestorePreviewSchema>;

/** Separately sampled current availability and holds for one Workspace. */
export const WorkspaceRestoreCurrentHoldsSchema = z.strictObject({
  sampledAt: z.iso.datetime(),
  workspaceId: WorkspaceIdSchema,
  workspaceExists: z.boolean(),
  lifecycleState: z.string().min(1).nullable(),
  status: z.string().min(1).nullable(),
  ownerUserId: UserIdSchema.nullable(),
  currentGeneration: z.number().int().positive().nullable(),
  currentRegistryRevision: z.number().int().nonnegative().nullable(),
  supersededByLaterGeneration: z.boolean().nullable(),
  scopeAdmitted: z.boolean(),
  admissionFailureCheck: z.string().min(1).nullable(),
  runningWorkCount: z.union([z.number().int().nonnegative(), z.literal('unknown')]),
  legalHoldRecordIds: z.union([z.array(z.string().min(1)), z.literal('unknown')]),
  pendingVaultConfirmations: z.array(
    z.strictObject({
      restoreId: z.string().min(1),
      backupStartedAt: z.iso.datetime(),
    })
  ),
  activeRestoringRequestId: RequestIdSchema.nullable(),
  leftoverRestoreSlots: z.array(
    z.strictObject({
      w7Revision: z.number().int().positive(),
      hasCandidate: z.boolean().nullable(),
      hasPredecessor: z.boolean().nullable(),
    })
  ),
  unreadableState: z.array(z.string().min(1)),
});
export type WorkspaceRestoreCurrentHolds = z.infer<typeof WorkspaceRestoreCurrentHoldsSchema>;

/** Unified restore result returned by backup-restore, recovery-inspect, recovery-finish, and recovery-abandon. */
export const WorkspaceRestoreResultSchema = z.strictObject({
  command: z.enum(['restore', 'inspect', 'finish', 'abandon']),
  disposition: z.enum(['restored', 'abandoned', 'pending', 'quarantined', 'uncertain']),
  workspaceId: WorkspaceIdSchema,
  workspaceName: z.string().min(1),
  currentRevision: z.number().int().nonnegative().optional(),
  attempt: z.strictObject({
    restoreOriginalKey: z.string().min(1),
    w7Revision: z.number().int().positive(),
    requestId: RequestIdSchema.nullable(),
    requestedBy: UserIdSchema.nullable(),
    finishedBy: z
      .strictObject({
        id: UserIdSchema,
        requestId: RequestIdSchema,
      })
      .nullable(),
  }),
  state: z.enum(['completed', 'abandoned', 'stopped', 'uncertain']),
  source: z.strictObject({
    backupId: WorkspaceBackupIdSchema.nullable(),
    manifestDigest: sha256Digest.nullable(),
    capturedAt: z.iso.datetime().nullable(),
    capturedRevision: z.number().int().nonnegative().nullable(),
    currentlyAvailable: z.boolean(),
  }),
  predecessor: z.strictObject({
    fromGeneration: z.number().int().positive(),
    preservationBackupId: WorkspaceBackupIdSchema.nullable(),
    preservationManifestDigest: sha256Digest.nullable(),
    kind: z.enum(['backup', 'as_found', 'unknown']),
  }),
  outcome: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('completed'),
      toGeneration: z.number().int().positive(),
      toRevision: z.number().int().positive(),
      placedInventoryDigest: sha256Digest.nullable(),
      interruptedTurnIds: z.array(TurnIdSchema),
      vault: WorkspaceRestoreVaultSchema.nullable(),
      knowledgeSchemaChange: WorkspaceRestoreKnowledgeSchemaChangeSchema.nullable(),
    }),
    z.strictObject({
      kind: z.literal('abandoned'),
      restoredToGeneration: z.number().int().positive(),
      toRevision: z.number().int().positive(),
    }),
    z.strictObject({
      kind: z.enum(['stopped', 'uncertain']),
      reason: z.string().min(1),
      hasCandidateStage: z.boolean().nullable(),
      hasPredecessorStage: z.boolean().nullable(),
    }),
  ]),
  currentState: WorkspaceRestoreCurrentHoldsSchema,
  capture: WorkspaceSnapshotReportSchema.shape.capture,
  nextAction: z.enum(['inspect', 'finish', 'abandon', 'review-secrets', 'check-and-reopen']),
  nextStep: z.strictObject({
    actor: z.enum(['administrator', 'owner-or-administrator']),
    summary: z.string().min(1),
    actions: z.array(z.string().min(1)),
  }),
  reason: z.string().min(1).optional(),
  presentation: z.strictObject({
    header: z.string().min(1),
    state: z.string().min(1),
    cameBack: z.string().min(1),
    notRestored: z.string().min(1),
    reset: z.string().min(1),
    savedSecrets: z.string().min(1).nullable(),
    nextStep: z.string().min(1),
  }),
});
export type WorkspaceRestoreResult = z.infer<typeof WorkspaceRestoreResultSchema>;

const administration = {
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials: ['local-user', 'user-session', 'deployment-administrator'],
  scope: { kind: 'server' },
  target: { kind: 'deployment' },
  policyOperation: 'api.call',
} as const;

/**
 * Closed online snapshot contracts. Capture, verify, download, preview, choice-bound restore,
 * remove and exact recovery of a stopped restore are composed.
 * Server admission supplies current administrator authority; the lifecycle owner performs try-freeze.
 */
export const WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS = {
  'workspace.backup-capture': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description: 'Capture one idle Workspace into an owned local operational backup.',
    inputSchema: z.strictObject({ ...localBackup, purpose: z.enum(['backup', 'move']) }),
    outputSchema: WorkspaceSnapshotReportSchema,
  },
  'workspace.backup-verify': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: false,
    description: 'Verify one owned local operational Workspace backup.',
    inputSchema: z.strictObject(localBackup),
    outputSchema: WorkspaceSnapshotReportSchema,
  },
  'workspace.backup-download': {
    stability: 'settled',
    ...administration,
    binding: 'streaming',
    mutating: false,
    description:
      'Download a sealed operational backup bundle as application/octet-stream; never an analytical V3 export.',
    inputSchema: z.strictObject(localBackup),
    outputSchema: z.unknown(),
  },
  'workspace.backup-restore-preview': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: false,
    description:
      'List restorable backups for one Workspace and compare a selected backup against the live Workspace without modifying anything.',
    inputSchema: z
      .strictObject({
        workspaceId: WorkspaceIdSchema,
        backupId: WorkspaceBackupIdSchema.optional(),
        acceptDamagedState: sha256Digest
          .optional()
          .describe(
            'Optional damageDigest accepted for a selected damaged Workspace preview. Only allowed when backupId is provided.'
          ),
      })
      .superRefine((value, ctx) => {
        if (value.acceptDamagedState !== undefined && value.backupId === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['acceptDamagedState'],
            message: 'acceptDamagedState is only allowed when backupId is selected.',
          });
        }
      }),
    outputSchema: WorkspaceRestorePreviewSchema,
  },
  'workspace.backup-restore': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Publish a fresh database generation for an Archived Workspace from its verified local backup after confirming the compared restore choice.',
    inputSchema: z.strictObject({
      ...localBackup,
      requestId: RequestIdSchema,
      confirmedChoice: WorkspaceRestoreCanonicalChoiceSchema,
      acceptDamagedState: sha256Digest
        .optional()
        .describe(
          'Separately accepts that the current Workspace is damaged and is kept only as it was found, which nobody can open, download or restore.'
        ),
    }),
    outputSchema: WorkspaceRestoreResultSchema,
  },
  'workspace.backup-remove': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Remove one backup of a Workspace for good, also the last one of a deleted Workspace. Nothing brings it back.',
    inputSchema: z.strictObject({
      ...localBackup,
      confirmation: z
        .string()
        .min(1)
        .describe('Exactly permanently-remove-workspace-backup:<backupId>.'),
    }),
    outputSchema: z.strictObject({
      ...localBackup,
      disposition: z
        .enum(['removed', 'unknown'])
        .describe(
          'removed: Core proved that no file of the backup is left. unknown: Core could not prove it. The backup cannot be used any more; send the same request again, or start Core again first.'
        ),
    }),
  },
  'workspace.recovery-inspect': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: false,
    description:
      'Show the proved result of one exact Workspace restore attempt and, separately, the current state and holds of the Workspace.',
    inputSchema: z.strictObject({
      workspaceId: WorkspaceIdSchema,
      selection: WorkspaceRestoreLookupSelectionSchema,
    }),
    outputSchema: WorkspaceRestoreResultSchema,
  },
  'workspace.recovery-finish': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Finish one exact stopped restore attempt identified by restoreOriginalKey and w7Revision, or let Core use a restored Workspace again.',
    inputSchema: z.strictObject({
      workspaceId: WorkspaceIdSchema,
      selection: WorkspaceRestoreAttemptSelectionSchema,
      moveTarget: WorkspaceMoveTargetSchema.optional(),
      targetW1Receipt: WorkspaceMoveW1ReceiptSchema.optional(),
    }),
    outputSchema: WorkspaceRestoreResultSchema,
  },
  'workspace.recovery-abandon': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Abandon one exact stopped restore attempt identified by restoreOriginalKey and w7Revision so the Workspace stays Archived as before.',
    inputSchema: z.strictObject({
      workspaceId: WorkspaceIdSchema,
      selection: WorkspaceRestoreAttemptSelectionSchema,
    }),
    outputSchema: WorkspaceRestoreResultSchema,
  },
} as const satisfies Record<string, OperationDefinition>;

/** Path-free capture and verification observations; no physical cleanup or external-effect inference. */
export type WorkspaceSnapshotReport = z.infer<typeof WorkspaceSnapshotReportSchema>;
/** Internal recovery-service report shape consumed by `restore-report.ts` for storage diagnostics. */
export type WorkspaceRecoveryReport = WorkspaceSnapshotReport & {
  readonly reason?: string | undefined;
};
/** Existing operational owner selected for lookup. */
export type WorkspaceSnapshotSelection = z.infer<typeof WorkspaceSnapshotSelectionSchema>;
