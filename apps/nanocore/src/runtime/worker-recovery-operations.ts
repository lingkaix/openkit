import {
  ListInterruptedWorkerStatesResponseSchema,
  type RECOVERY_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { RetryInterruptedWorkerCheckpointResponseSchema } from '@openkit/protocol/retained';
import { type FamilyImplementations, stillReadableWorkspaces } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import {
  listWorkspaceWorkerRecoveryOffMain,
  retryInterruptedWorkerCheckpointOffMain,
} from '../storage/worker-checkpoint-storage-ops.js';
import { parseWorkerCheckpointContextAssembly } from './worker-checkpoints.js';

/** Off-Main implementations of `recovery.worker-list` and `recovery.checkpoint-retry`. */
export function createRecoveryOperationImplementations(deps: { readonly dataRoot: string }) {
  const { dataRoot } = deps;
  return {
    'recovery.worker-list': async (_input, context) => {
      const workspaceIds =
        context.scope.kind === 'authorized-workspace-set' ? context.scope.workspaceIds : [];
      const materializedAt = new Date().toISOString();
      const items = [];
      for (const workspaceId of workspaceIds) {
        const rows = await listWorkspaceWorkerRecoveryOffMain(
          dataRoot,
          workspaceId,
          context.caller,
          context.signal
        );
        for (const { checkpoint, retryEligible } of rows) {
          const parsedAssembly = parseWorkerCheckpointContextAssembly(
            checkpoint.diagnosticsSummary
          );
          const contextAssembly =
            parsedAssembly && parsedAssembly.contextRefs.length > 0
              ? {
                  contextDigest: parsedAssembly.contextDigest,
                  contextRefs: parsedAssembly.contextRefs.slice(0, 50),
                }
              : null;
          const choices: (
            | { readonly kind: 'inspect'; readonly label: string; readonly recommended: true }
            | { readonly kind: 'retry'; readonly label: string }
            | { readonly kind: 'request_human'; readonly label: string }
          )[] = [
            {
              kind: 'inspect',
              label: 'Inspect interrupted worker evidence',
              recommended: true,
            },
            ...(retryEligible
              ? [{ kind: 'retry' as const, label: 'Release for a fresh start' }]
              : []),
            {
              kind: 'request_human',
              label: 'Ask the user how to recover this worker turn',
            },
          ];
          items.push({
            kind: 'interrupted_worker_state' as const,
            checkpointId: checkpoint.checkpointId,
            workspaceId: checkpoint.workspaceId,
            threadId: checkpoint.threadId,
            turnId: checkpoint.turnId,
            goalId: checkpoint.goalId,
            taskId: checkpoint.taskId,
            stage: checkpoint.stage,
            iteration: checkpoint.iteration,
            workerSessionId: checkpoint.workerSessionId,
            contextDigest: checkpoint.contextDigest,
            contextAssembly,
            stopReason: checkpoint.stopReason,
            diagnosticsSummary: checkpoint.diagnosticsSummary,
            replayInstruction: false as const,
            choices,
            materializedAt,
            sourceUpdatedAt: checkpoint.updatedAt,
          });
        }
      }
      const readable = await stillReadableWorkspaces(context);
      return ListInterruptedWorkerStatesResponseSchema.parse({
        items: items.filter(({ workspaceId }) => readable.has(workspaceId)),
      });
    },

    'recovery.checkpoint-retry': async (input, context) => {
      if (context.publicRequestId && context.publicRequestId !== input.requestId) {
        throw new OperationError(
          'invalid_request',
          'Recovery retry requestId must match the X-Request-Id header.',
          400
        );
      }
      const result = await retryInterruptedWorkerCheckpointOffMain(
        dataRoot,
        {
          caller: context.caller,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
          requestId: input.requestId,
          timestamp: new Date().toISOString(),
        },
        context.signal
      );
      return RetryInterruptedWorkerCheckpointResponseSchema.parse(result);
    },
  } satisfies FamilyImplementations<typeof RECOVERY_OPERATION_DEFINITIONS>;
}
