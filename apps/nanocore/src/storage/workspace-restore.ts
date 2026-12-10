import {
  type WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS,
  WorkspaceSnapshotReportSchema,
} from '@openkit/app-api-schemas';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { ConvergenceRemovedError } from '../operation-error-core.js';
import {
  inspectWorkspaceSnapshot,
  invokeWorkspaceRecoveryOperation,
  type WorkspaceBackupStageInput,
  workspaceSnapshotOperationPolicy,
} from './workspace-backup.js';
import type { WorkspaceBackupManifest } from './workspace-backup-bundle.js';
import { readWorkspaceLifecycleReceipt } from './workspace-lifecycle.js';
import {
  inspectWorkspaceRecoveryAtCore,
  readWorkspaceCaptureRecoveryAtCore,
} from './workspace-move.js';
import type { WorkspaceRecoveryCliArgs } from './workspace-recovery-cli.js';
import { readRecoveryExecution, recoveryReport } from './workspace-recovery-journal.js';

type TargetArgs = Extract<WorkspaceRecoveryCliArgs, { command: 'restore' | 'move-in' }>;
export type WorkspaceTargetRecoveryInput = TargetArgs & {
  readonly expectedRelease: WorkspaceBackupManifest['release'];
  readonly snapshotSource?: WorkspaceBackupStageInput['snapshotSource'];
};

/** Composes same-deployment restore through the existing target and admission owners only. */
export function createWorkspaceRestoreOperationImplementations(
  dependencies: OperationInvocationDependencies
) {
  return {
    // Finish and abandon publish or rename back Workspace bytes (B-1); disabled until rebuilt.
    'workspace.recovery-finish': async () => {
      throw new ConvergenceRemovedError('B-1');
    },
    'workspace.recovery-abandon': async () => {
      throw new ConvergenceRemovedError('B-1');
    },
    'workspace.recovery-inspect': (
      input: import('zod').infer<
        (typeof WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS)['workspace.recovery-inspect']['inputSchema']
      >,
      context: AdmittedOperationContext
    ) =>
      invokeWorkspaceRecoveryOperation(async () => {
        const owned = workspaceSnapshotOperationPolicy(dependencies, context);
        const selected = { ...input, dataRoot: owned.dataRoot };
        if (input.selection.kind === 'admission') {
          const receipt = readWorkspaceLifecycleReceipt(
            { coreDb: owned.coreDb, workspaceId: input.workspaceId },
            'workspace.backup-restore',
            input.selection.requestId
          );
          if (receipt) {
            return WorkspaceSnapshotReportSchema.parse({
              ...WorkspaceSnapshotReportSchema.parse(JSON.parse(receipt)),
              command: 'inspect',
              selection: input.selection,
            });
          }
          return WorkspaceSnapshotReportSchema.parse(
            inspectWorkspaceRecoveryAtCore(owned.coreDb, selected)
          );
        }
        const facts = readWorkspaceCaptureRecoveryAtCore(owned.coreDb, selected);
        const state = facts.capture;
        const current = facts;
        const retained = readRecoveryExecution(owned.coreDb, input.selection.backupId);
        if (retained)
          return WorkspaceSnapshotReportSchema.parse(
            inspectWorkspaceRecoveryAtCore(owned.coreDb, selected, {
              revision: current.revision,
              movedOut: !!current.movedOut,
            })
          );
        // SQL lifecycle alone proves neither capture purpose nor a transferable seal.
        const basic = {
          command: 'inspect' as const,
          workspaceId: input.workspaceId,
          selection: input.selection,
          currentRevision: current.revision,
          droppedSourceMemberIds: [],
          restrictedRecovery: false as const,
        };
        if (state.state !== 'finished')
          return WorkspaceSnapshotReportSchema.parse({
            ...basic,
            disposition: state.state === 'abandoned' ? 'abandoned' : 'pending',
            nextAction: state.state === 'active' ? 'abandon' : 'none',
          });
        const verified = await inspectWorkspaceSnapshot(
          { workspaceId: input.workspaceId, backupId: input.selection.backupId },
          owned
        );
        owned.currentAuthority();
        return WorkspaceSnapshotReportSchema.parse({
          ...recoveryReport('inspect', 'sealed', verified.report),
          ...basic,
        });
      }),
    // Restore can replace newer Workspace bytes with an older valid copy (B-1); disabled until rebuilt.
    'workspace.backup-restore': async () => {
      throw new ConvergenceRemovedError('B-1');
    },
  };
}
