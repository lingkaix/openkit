import { responsibleUserIdForActor, type Turn } from '@openkit/protocol';
import { agentRequiredPlanRights } from '../agents/setup-resolver.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import {
  type AutomationStore,
  verifyAutomationQueueEntryForDispatch,
} from '../lib/automation-store.js';
import { withSchedulerLaunchAuthority } from '../policy/worker-lineage-authorizer.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { findSchedulerAdmissionForOccurrenceOffMain } from '../storage/scheduler-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { goalTaskOperations } from './goal-task-operations.js';
import { whyGoalTaskEnvelopeRefuses } from './goal-task-plan.js';
import type { AdmittedTurn, TurnStart } from './turn-execution.js';

/** A Worker Turn that has not started yet, and what admitted it. */
export interface WaitingLaunch {
  readonly turn: AdmittedTurn;
  readonly storedTurn: Pick<Turn, 'triggerActor' | 'agentId'>;
  readonly start: Pick<TurnStart, 'credential' | 'serverAdminTokenId'>;
  /** The entry of the occurrence, when an Automation started the Turn. */
  readonly queueEntryId: string;
}

/**
 * Why what admitted a Worker Turn does not allow its start any more, or null while it does.
 *
 * A Turn can wait long for a Host. Everything that admitted it is asked again here and nowhere else:
 * the person that it works for, the occurrence of an Automation, and, for every Turn of a Goal
 * Task, the current approved Plan envelope (plus the exact Plan/intent basis for Coordinator-given
 * work that has not started yet). After the start, the Tools, secrets, and login of the Worker
 * have their own checks.
 */
export async function whyLaunchIsRefused(
  {
    dataRoot,
    automationStore,
    runtimeConfig,
  }: {
    readonly dataRoot: string;
    readonly automationStore: AutomationStore | undefined;
    readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
  },
  { turn, storedTurn, start, queueEntryId }: WaitingLaunch
): Promise<{ readonly code: string; readonly message: string } | null> {
  const { workspaceId, threadId, turnId } = turn;
  const { triggerActor, agentId } = storedTurn;
  const notAuthorized = {
    code: 'workspace_access_denied',
    message: 'Caller no longer has authority to run this Turn.',
  };
  const humanKernel = await withSchedulerLaunchAuthority(
    { dataRoot },
    {
      ...{ workspaceId, triggerActor },
      serverAdminTokenId: start.serverAdminTokenId,
      credentialRef: start.credential,
    },
    (allowed) => allowed
  ).catch(() => null);
  if (!humanKernel) return notAuthorized;
  if (triggerActor.kind === 'automation') {
    const lookup = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
      queueEntryId,
      turnId,
    }).catch(() => null);
    const isCurrent =
      automationStore &&
      lookup?.kind === 'one' &&
      (await verifyAutomationQueueEntryForDispatch(automationStore, lookup.entry).catch(
        () => null
      ));
    if (!isCurrent) return notAuthorized;
  }
  const task = await getCoreStorageClient(dataRoot).read(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
    goalTaskOperations.ops.scope,
    { workspaceId, threadId, turnId, caller: CORE_CALLER }
  );
  if (!task) return null;
  const resolvedAgentId = agentId ?? '';
  const refusal = whyGoalTaskEnvelopeRefuses(task, {
    workspaceId,
    agentId: resolvedAgentId,
    responsibleUserId: responsibleUserIdForActor(triggerActor),
    humanKernel,
    requiredRights: agentRequiredPlanRights(runtimeConfig.current(), workspaceId, resolvedAgentId),
    isGiven: task.isGiven,
  });
  return refusal ? { code: refusal.code, message: refusal.message } : null;
}
