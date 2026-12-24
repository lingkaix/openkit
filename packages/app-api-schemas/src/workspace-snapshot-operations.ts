import { RequestIdSchema, UserIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import {
  WorkspaceBackupIdSchema,
  WorkspaceMoveTargetSchema,
  WorkspaceMoveW1ReceiptSchema,
  WorkspaceSnapshotReportSchema,
  WorkspaceSnapshotSelectionSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const localBackup = { workspaceId: WorkspaceIdSchema, backupId: WorkspaceBackupIdSchema };
const ownedRecovery = {
  workspaceId: WorkspaceIdSchema,
  selection: WorkspaceSnapshotSelectionSchema,
};

/** What a person learns about one restore. Only these operations tell why it stopped. */
const WorkspaceRecoveryReportSchema = WorkspaceSnapshotReportSchema.extend({
  reason: z
    .string()
    .min(1)
    .optional()
    .describe('Why the Workspace is closed, and what the next action does. Absent when it is not.'),
});

const administration = {
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials: ['local-user', 'user-session', 'deployment-administrator'],
  scope: { kind: 'server' },
  target: { kind: 'deployment' },
  policyOperation: 'api.call',
} as const;

/**
 * Closed online snapshot contracts. Capture, verify, download, restore, remove and the recovery of a stopped
 * restore are composed. The MOVE verbs stay uncomposed until their complete implementation.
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
  'workspace.backup-restore': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Publish a fresh database generation for an Archived Workspace from its verified local backup.',
    inputSchema: z.strictObject({
      ...localBackup,
      requestId: RequestIdSchema,
      acknowledgeLostSafety: z.boolean(),
      acceptDamagedState: z
        .string()
        .regex(/^sha256:[a-f0-9]{64}$/)
        .optional()
        .describe(
          'Accepts that the current Workspace is damaged and is kept only as it was found, which nobody can restore. Takes damageDigest from the details of a workspace_damaged refusal.'
        ),
    }),
    outputSchema: WorkspaceSnapshotReportSchema,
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
  'workspace.move-out': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description: 'Seal one prepared operational backup and its exact moved-out Workspace revision.',
    inputSchema: z.strictObject({ ...localBackup, expectedRevision: count.min(1) }),
    outputSchema: WorkspaceSnapshotReportSchema,
  },
  'workspace.move-in': {
    stability: 'release-coupled',
    ...administration,
    binding: 'streaming',
    mutating: true,
    binaryRequestBody: {
      mediaType: 'application/octet-stream',
      description:
        'The complete sealed operational Workspace backup bundle, verified before target freeze; not an analytical archive.',
    },
    description: 'Verify and admit one streamed MOVE bundle with an injective account map.',
    inputSchema: z.strictObject({
      workspaceId: WorkspaceIdSchema,
      requestId: RequestIdSchema,
      targetOwnerId: UserIdSchema.optional(),
      memberMappings: z.array(
        z.strictObject({ sourceAccountId: UserIdSchema, targetAccountId: UserIdSchema })
      ),
    }),
    outputSchema: WorkspaceSnapshotReportSchema,
  },
  'workspace.recovery-inspect': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: false,
    description:
      'Show whether the restore of a Workspace that a request or a backup started is done, undone or stopped, and why.',
    inputSchema: z.strictObject(ownedRecovery),
    outputSchema: WorkspaceRecoveryReportSchema,
  },
  'workspace.recovery-finish': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Finish a stopped restore of a Workspace from the same verified backup, or let Core use a restored Workspace again.',
    inputSchema: z.strictObject({
      ...ownedRecovery,
      moveTarget: WorkspaceMoveTargetSchema.optional(),
      targetW1Receipt: WorkspaceMoveW1ReceiptSchema.optional(),
    }),
    outputSchema: WorkspaceRecoveryReportSchema,
  },
  'workspace.recovery-abandon': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Abandon a stopped restore, so that the Workspace is Archived again as it was before the restore.',
    inputSchema: z.strictObject(ownedRecovery),
    outputSchema: WorkspaceRecoveryReportSchema,
  },
  'workspace.move-reactivate': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Reactivate the exact moved-out revision after explicit target-fencing and copy-retirement acknowledgement.',
    inputSchema: z.strictObject({
      ...localBackup,
      expectedRevision: count.min(1),
      acknowledgeTargetFenced: z.boolean(),
      acknowledgeCopiesRetired: z.boolean(),
    }),
    outputSchema: WorkspaceSnapshotReportSchema,
  },
} as const satisfies Record<string, OperationDefinition>;

/** Path-free capture and recovery observations; no physical cleanup or external-effect inference. */
export type WorkspaceSnapshotReport = z.infer<typeof WorkspaceSnapshotReportSchema>;
/** The report of `workspace.recovery-inspect`, `-finish` and `-abandon`. */
export type WorkspaceRecoveryReport = z.infer<typeof WorkspaceRecoveryReportSchema>;
/** Existing operational owner selected for inspect, finish or abandon. */
export type WorkspaceSnapshotSelection = z.infer<typeof WorkspaceSnapshotSelectionSchema>;
