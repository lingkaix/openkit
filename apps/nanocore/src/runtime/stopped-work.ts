import { isSealedTurnTerminal, RequestIdSchema } from '@openkit/protocol';
import { scopeAdmissionFailures } from '../bootstrap/readiness.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import type { AdmissionReaders } from '../operation-admission.js';
import { type OperationImplementations, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import { type AbandonAttemptInput, stoppedWorkStorageOperations } from './stopped-work-storage.js';
import { withNanoHostStore } from './worker-backend-session-storage-ops.js';

const { abandon, attemptWorkspace, cleanupView } = stoppedWorkStorageOperations.ops;

/** The checks whose failure an administrator can see on a quarantined Workspace. */
const QUARANTINE_CHECKS = ['layout', 'database', 'records', 'recovery'] as const;

/**
 * Lets an administrator see what a stopped Worker left behind, and end it (A-FLT-30, A-FLT-54,
 * A-FLT-80). The abandonment frees the Turn, the Thread and the session. It changes neither the
 * unknown outcome nor a Sandbox or a Volume; those stay held until their Host proves their end.
 */
export function createStoppedWorkOperations(
  dataRoot: string,
  /** One snapshot of the live targets, without the physical connections. */
  readConnectedHosts: () =>
    | readonly { readonly targetId: string; readonly physicalEpoch: string }[]
    | null
): {
  readonly operations: Pick<
    OperationImplementations,
    'administration.cleanup-read' | 'administration.attempt-abandon'
  >;
  readonly attempt: NonNullable<AdmissionReaders['attempt']>;
} {
  const client = () => getCoreStorageClient(dataRoot);
  const findAttempt = (attemptId: string) =>
    client().read(coreTarget(dataRoot), attemptWorkspace, { caller: CORE_CALLER, attemptId });

  /** Only a Turn that has ended leaves something behind. Its Worker may still run before that. */
  async function requireEndedTurn(
    attemptId: string
  ): Promise<NonNullable<AbandonAttemptInput['endedTurn']>> {
    const attempt = await findAttempt(attemptId);
    if (!attempt) throw new OperationError('not_found', 'Worker attempt not found.', 404);
    const { workspaceId, turnId } = attempt;
    const { status, completedAt } = await getTurnMetadata(
      workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
      turnId
    );
    if (!isSealedTurnTerminal(status))
      throw new OperationError(
        'attempt_not_stopped',
        'The Turn of this attempt still runs. Stop it first.',
        409
      );
    return { turnId, status, completedAt };
  }

  return {
    operations: {
      'administration.cleanup-read': async (_input, { caller }) => {
        const quarantined = scopeAdmissionFailures(dataRoot).flatMap(({ scope, id, check }) => {
          const failed = QUARANTINE_CHECKS.find((name) => name === check);
          return scope === 'workspace' && failed ? [{ workspaceId: id, check: failed }] : [];
        });
        const connectedHosts = (readConnectedHosts() ?? []).map(({ targetId, physicalEpoch }) => ({
          targetId,
          physicalEpoch,
        }));
        const read = (isHostReadable: boolean) =>
          client().read(coreTarget(dataRoot), cleanupView, {
            caller,
            observedAt: new Date().toISOString(),
            isHostReadable,
            connectedHosts,
            quarantined,
          });
        return read(true).catch((error: unknown) => {
          // The store of the Host is lost. The view shows the rest, and says what is missing.
          if (error instanceof ControlStoreWorkerError && error.code === 'not-open')
            return read(false);
          throw error;
        });
      },

      'administration.attempt-abandon': async (
        { attemptId, expectedRevision, scopes },
        context
      ) => {
        const { actorRef, authentication, publicRequestId } = context;
        const { selfMemoryAccess: _notAnAuthority, ...credential } = publicOperationActor(context);
        const requestId = RequestIdSchema.safeParse(publicRequestId);
        if (!requestId.success)
          throw new OperationError('invalid_request', 'Invalid operation input.', 400);
        const input: AbandonAttemptInput = {
          credential,
          requestId: requestId.data,
          actor: actorRef,
          authentication: authentication ?? null,
          attemptId,
          expectedRevision,
          scopes,
          endedTurn: null,
        };
        const target = coreTarget(dataRoot);
        const done = await withNanoHostStore(async () => {
          const earlier = await client().findReplay(target, abandon, input);
          if (earlier) return earlier.value;
          const endedTurn = await requireEndedTurn(attemptId);
          return (await client().write(target, abandon, { ...input, endedTurn })).value;
        }).catch((error: unknown) => {
          if (error instanceof OperationError && error.code === 'revision_conflict')
            throw new OperationError(
              'revision_conflict',
              'What this attempt holds has changed. Read administration.cleanup-read again.',
              409,
              { cause: error }
            );
          throw error;
        });
        return {
          receipt: {
            execution: { owner: { kind: 'server' as const }, executionId: done.attemptId },
            stepId: done.auditEventId,
          },
          remainingScopeRefs: [...done.remainingScopeRefs],
        };
      },
    },

    attempt: async (attemptId) => {
      const attempt = await findAttempt(attemptId);
      return attempt ? { workspaceId: attempt.workspaceId } : null;
    },
  };
}
