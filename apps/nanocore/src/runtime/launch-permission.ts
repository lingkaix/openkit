import type { Turn } from '@openkit/protocol';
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
import { whyPlanRefuses } from './goal-task-plan.js';
import type { AdmittedTurn, TurnStart } from './turn-execution.js';

/** Why work that waits does not start after a change of its Goal, in words for the Coordinator. */
const CHANGED_SINCE = {
  plan: 'The Plan under which this work was given is not the approved Plan any more. Read the Goal, and give the work again under the approved Plan.',
  intent:
    'The intent of the Goal has changed since this work was given. Read the Goal, and give the work again if it still serves the intent.',
};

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
 * the person that it works for, the occurrence of an Automation, and, when the Coordinator of a Goal
 * gave the work, the Plan and the intent that it was given under. After the start, the Tools of the
 * Worker have their own check.
 */
export async function whyLaunchIsRefused(
  {
    dataRoot,
    automationStore,
  }: { readonly dataRoot: string; readonly automationStore: AutomationStore | undefined },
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
  if (!task?.isGiven) return null;
  const { domain, resources, changed } = task;
  if (changed) return { code: 'goal_task_not_allowed', message: CHANGED_SINCE[changed] };
  return whyPlanRefuses({ domain, resources, workspaceId, agentId: agentId ?? '', humanKernel });
}
