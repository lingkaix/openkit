import type { PolicyDecision } from '@openkit/policy-kernel';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { responsibleUserIdForActor } from '@openkit/protocol';
import type { ThreadPolicyActor } from '../auth/identity.js';
import { resolveWorkspaceAuthoritySnapshot } from '../auth/identity-port.js';
import {
  type WorkspaceMembershipQuerySelector,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import type {
  AssistantOperationInvocationContext,
  OperationInvocationContext,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { compiledPolicyDocument } from '../policy/compiled-policy.js';
import {
  isAuthoritySnapshotUnavailable,
  isCurrentDeploymentAdministrator,
  readCurrentWorkspacePolicy,
} from '../policy/operation-authorizer.js';
import {
  evaluatePolicyKernel,
  readThreadPolicyFacts,
  selectThreadBoundaries,
} from '../policy/policy-port.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
  selectorForSchedulerAdmission,
} from '../policy/worker-lineage-authorizer.js';
import {
  type ClosedThreads,
  CORE_CALLER,
  type UserStorageCaller,
} from '../storage/storage-caller.js';
import type { ThreadAudience } from './history-operations.js';
import { getThreadAudience, listThreadFamilyAudiences, workspaceHistory } from './work-history.js';

/** Where a Thread decision reads its stored facts and its loaded Policy. */
export interface ThreadAccessOwner {
  readonly dataRoot: string;
  readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
}

/** An admitted entry that asks for a Thread. */
export type ThreadAccessEntry =
  | Exclude<OperationInvocationContext, { kind: 'bootstrap' }>
  | AssistantOperationInvocationContext;

/** The Agent that a verified Worker entry runs. */
export interface WorkerAgent {
  readonly agentId: string;
}

/** Reads the loaded resource Policy of one Workspace: every restriction, and the permissions of authors who are still current. */
export function workspaceResourcePolicy(
  owner: ThreadAccessOwner,
  workspaceId: string
): PolicyDocumentV1 | null {
  const loaded = findWorkspaceConfig(owner.runtimeConfig.current(), workspaceId);
  if (!loaded) return null;
  const policy = loaded.config.workspace.policy?.mediation;
  if (!policy?.statements.length) return { schemaVersion: 1, statements: [] };
  return readCurrentWorkspacePolicy({ coreDb: owner, workspaceId, policy });
}

/** Selects the people that the loaded Policy names: a permission counts only while its author is current, a restriction always. */
export function policyAuthorFacts(
  { runtimeConfig }: Pick<ThreadAccessOwner, 'runtimeConfig'>,
  workspaceId?: string
): Pick<WorkspaceMembershipQuerySelector, 'extraUserIds' | 'includeAdminTokensForUserIds'> {
  const loaded = runtimeConfig.current();
  const documents: (PolicyDocumentV1 | undefined)[] = [
    loaded.openKitConfig.policy?.mediation,
    ...loaded.workspaceConfigs
      .filter((entry) => !workspaceId || entry.workspaceId === workspaceId)
      .map((entry) => entry.config.workspace.policy?.mediation),
  ];
  const authors = new Set<string>();
  const referencedUsers = new Set<string>();
  for (const document of documents) {
    if (!document) continue;
    const compiled = compiledPolicyDocument(document);
    for (const id of compiled.authorIds) authors.add(id);
    for (const id of compiled.referencedHumanIds) referencedUsers.add(id);
  }
  return referencedUsers.size > 0
    ? {
        extraUserIds: [...referencedUsers],
        ...(authors.size > 0 ? { includeAdminTokensForUserIds: [...authors] } : {}),
      }
    : {};
}

/**
 * Admits an entry to one Thread for one operation, and returns the Thread facts.
 *
 * Call it inside the authority snapshot of the entry, after the Workspace admitted it. A Thread that
 * does not exist and a Thread that the entry may not use give the same answer.
 */
export async function requireThreadAccess(
  owner: ThreadAccessOwner,
  entry: ThreadAccessEntry,
  workspaceId: string,
  threadId: string,
  operation = 'thread.read',
  worker?: WorkerAgent | null
): Promise<ThreadAudience> {
  const audience = await getThreadAudience(
    workspaceHistory(owner.dataRoot, workspaceId, CORE_CALLER),
    threadId
  );
  if (!audience || !mayUseThread(owner, entry, workspaceId, audience, operation, worker))
    throw new OperationError('not_found', 'Thread not found.', 404);
  return audience;
}

/** Decides one Thread from facts that are already read. */
export function mayUseThread(
  owner: ThreadAccessOwner,
  entry: ThreadAccessEntry,
  workspaceId: string,
  audience: ThreadAudience,
  operation = 'thread.read',
  worker?: WorkerAgent | null
): boolean {
  const userId =
    entry.kind === 'worker' ? responsibleUserIdForActor(entry.actor) : entry.actor.userId;
  if (!userId || (entry.kind === 'worker' && !worker)) return false;
  return isAllowed(owner, workspaceId, audience, operation, {
    userId,
    isAdministrator:
      entry.kind !== 'worker' && isCurrentDeploymentAdministrator(owner, entry.actor),
    actor:
      entry.kind === 'worker'
        ? {
            kind: 'agent',
            userId,
            agentId: worker!.agentId,
            processId: entry.lineage.launchId,
          }
        : { kind: 'user', userId },
  });
}

/**
 * Decides one Thread for the person that a Worker acts for, whatever its Agent may do there. Call it
 * inside the authority snapshot that proved the right of this person on the Workspace.
 */
export function mayPersonUseThread(
  owner: ThreadAccessOwner,
  { userId, isAdministrator }: { readonly userId: string; readonly isAdministrator: boolean },
  workspaceId: string,
  audience: ThreadAudience,
  operation = 'thread.read'
): boolean {
  const actor = { kind: 'user' as const, userId };
  return isAllowed(owner, workspaceId, audience, operation, { userId, isAdministrator, actor });
}

/** Admission facts that decide whether a person may run and launch a Worker Turn now. */
export type TurnStartAuthorityInput = Pick<
  SchedulerAdmissionAuthorityRecord,
  'workspaceId' | 'triggerActor' | 'serverAdminTokenId' | 'credentialRef'
>;

/** Thread target for a Turn start decision; only a pre-Thread event may omit a Thread audience. */
export type TurnStartThreadTarget =
  | { readonly kind: 'audience'; readonly audience: ThreadAudience }
  | { readonly kind: 'before-thread' };

/**
 * Decides whether the responsible person of a Turn may run and launch it now: Workspace `turn.run`
 * and `runtime.launch`, then Thread audience and Workspace resource Policy for `turn.run`.
 *
 * Uses one off-Main authority snapshot covering both the initiating credential and Policy authors.
 * Returns the allowing `runtime.launch` Policy decision, or null when access is proved refused.
 * Throws when any required authority or Policy fact cannot be read.
 */
export function evaluateTurnStartAuthority(
  owner: ThreadAccessOwner,
  admission: TurnStartAuthorityInput,
  thread: TurnStartThreadTarget
): Promise<PolicyDecision | null> {
  const { workspaceId, triggerActor } = admission;
  const person = selectorForSchedulerAdmission(admission);
  const authors = policyAuthorFacts(owner, workspaceId);
  const extraUserIds = [
    ...new Set([...(person.extraUserIds ?? []), ...(authors.extraUserIds ?? [])]),
  ];
  return withWorkerWorkspaceMembership(
    owner,
    {
      ...person,
      ...authors,
      ...(extraUserIds.length > 0 ? { extraUserIds } : {}),
    },
    () => {
      const turnAuthority = currentSchedulerAdmissionWorkspaceAuthority(
        owner,
        admission,
        'turn.run',
        true,
        { dependencyFailure: 'throw' }
      );
      if (!turnAuthority) return null;
      let launchDecision: PolicyDecision | undefined;
      const launchAuthority = currentSchedulerAdmissionWorkspaceAuthority(
        owner,
        admission,
        'runtime.launch',
        true,
        {
          dependencyFailure: 'throw',
          onEvaluation: (evaluation) => {
            launchDecision = evaluation.decision;
          },
        }
      );
      if (!launchAuthority || !launchDecision) return null;
      if (thread.kind === 'before-thread') return launchDecision;
      const userId = responsibleUserIdForActor(triggerActor);
      if (!userId) return null;
      if (!workspaceResourcePolicy(owner, workspaceId)) {
        throw new OperationError(
          'operation_unavailable',
          'The resource Policy of the Workspace is not available.',
          503
        );
      }
      // Presented administrator credentials keep Thread eligibility while current (A-POL-74, A-POL-80);
      // Workspace resource Policy restrictions still apply over them (A-POL-75).
      const isAdministrator =
        turnAuthority === 'administrator' && launchAuthority === 'administrator';
      return mayPersonUseThread(
        owner,
        { userId, isAdministrator },
        workspaceId,
        thread.audience,
        'turn.run'
      )
        ? launchDecision
        : null;
    }
  );
}

function isAllowed(
  owner: ThreadAccessOwner,
  workspaceId: string,
  audience: ThreadAudience,
  operation: string,
  who: {
    readonly userId: string;
    readonly isAdministrator: boolean;
    readonly actor: ThreadPolicyActor;
  }
): boolean {
  if (audience.thread.visibility === 'server') return false;
  const policy = workspaceResourcePolicy(owner, workspaceId);
  if (!policy) return false;
  const { userId, isAdministrator, actor } = who;
  return (
    evaluatePolicyKernel(
      readThreadPolicyFacts({
        workspaceId,
        thread: audience.thread,
        ancestorThreadIds: audience.ancestorThreadIds,
        userId,
        administrator: isAdministrator,
        personalWorkspaceId:
          audience.workspaceKind === 'personal'
            ? (resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.users[userId]
                ?.personalWorkspaceId ?? undefined)
            : undefined,
        actor,
        operation,
        policy,
      })
    ).effect === 'allow'
  );
}

/**
 * Finds the Threads that the resource Policies of some Workspaces close to an entry, and those that
 * they close to some other member.
 *
 * Storage reads leave them out by themselves, because the caller of the call carries this result. So
 * a list, a count or a search needs no Policy check of its own. A Workspace without a managed Thread
 * costs no read.
 */
export async function closedThreadsOf(
  owner: ThreadAccessOwner,
  entry: ThreadAccessEntry,
  workspaceIds: readonly string[],
  worker?: WorkerAgent | null
): Promise<ClosedThreads> {
  const threadIds: string[] = [];
  const restrictedThreadIds: string[] = [];
  const restrictedBoundaries: Record<string, readonly string[]> = {};
  const unreadable: string[] = [];
  for (const workspaceId of workspaceIds) {
    const managed = managedThreadIds(owner, workspaceId);
    if (!managed) unreadable.push(workspaceId);
    if (!managed?.length) continue;
    const managedSet = new Set(managed);
    const history = workspaceHistory(owner.dataRoot, workspaceId, CORE_CALLER);
    for (const audience of await listThreadFamilyAudiences(history, managed)) {
      const id = audience.thread.id;
      restrictedThreadIds.push(id);
      restrictedBoundaries[id] = [id, ...audience.ancestorThreadIds].filter((candidate) =>
        managedSet.has(candidate)
      );
      if (!mayUseThread(owner, entry, workspaceId, audience, 'thread.read', worker))
        threadIds.push(id);
    }
  }
  return { threadIds, restrictedThreadIds, workspaceIds: unreadable, restrictedBoundaries };
}

/** Builds a Workspace `UserStorageCaller` with loaded closed-Thread facts for one user. */
export async function workspaceUserCaller(
  owner: ThreadAccessOwner,
  workspaceId: string,
  userId: string
): Promise<UserStorageCaller> {
  const authors = policyAuthorFacts(owner, workspaceId);
  const closed = await withWorkerWorkspaceMembership(
    owner,
    {
      mode: 'workspace',
      workspaceId,
      ...authors,
      extraUserIds: [...new Set([userId, ...(authors.extraUserIds ?? [])])],
    },
    () =>
      closedThreadsOf(owner, { kind: 'public', actor: { kind: 'local', userId } }, [workspaceId])
  );
  return { kind: 'user', userId, isDeploymentAdministrator: false, closed };
}

/** Threads that have a boundary of their own in the Policy of a Workspace; null if it cannot be read. */
function managedThreadIds(owner: ThreadAccessOwner, workspaceId: string): string[] | null {
  let policy: PolicyDocumentV1 | null;
  try {
    policy = workspaceResourcePolicy(owner, workspaceId);
  } catch (error) {
    if (isAuthoritySnapshotUnavailable(error)) throw error;
    return null;
  }
  if (!policy) return null;
  const named = policy.statements.flatMap(({ scope }) =>
    scope.resources.flatMap((resource) =>
      resource.kind === 'container' && resource.container.kind === 'thread'
        ? [resource.container.id]
        : []
    )
  );
  return selectThreadBoundaries(policy, [...new Set(named)]).flatMap(({ id, managed }) =>
    managed ? [id] : []
  );
}
