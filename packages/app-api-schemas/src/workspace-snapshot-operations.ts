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

const administration = {
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials: ['local-user', 'user-session', 'deployment-administrator'],
  scope: { kind: 'server' },
  target: { kind: 'deployment' },
  policyOperation: 'api.call',
} as const;

/**
 * Closed online snapshot contracts; capture, verify, download, restore and recovery inspection are composed.
 * Remaining verbs stay uncomposed until their complete scoped recovery implementation.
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
    description: 'Inspect an exact operational capture or target-admission owner.',
    inputSchema: z.strictObject(ownedRecovery),
    outputSchema: WorkspaceSnapshotReportSchema,
  },
  'workspace.recovery-finish': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Explicitly finish the selected owned recovery under current proofs and authority.',
    inputSchema: z.strictObject({
      ...ownedRecovery,
      moveTarget: WorkspaceMoveTargetSchema.optional(),
      targetW1Receipt: WorkspaceMoveW1ReceiptSchema.optional(),
    }),
    outputSchema: WorkspaceSnapshotReportSchema,
  },
  'workspace.recovery-abandon': {
    stability: 'release-coupled',
    ...administration,
    binding: 'json',
    mutating: true,
    description:
      'Close the selected recovery publication right before retiring its owned candidate.',
    inputSchema: z.strictObject(ownedRecovery),
    outputSchema: WorkspaceSnapshotReportSchema,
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
/** Existing operational owner selected for inspect, finish or abandon. */
export type WorkspaceSnapshotSelection = z.infer<typeof WorkspaceSnapshotSelectionSchema>;
