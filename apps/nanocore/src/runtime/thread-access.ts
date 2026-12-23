import type { PolicyDocumentV1 } from '@openkit/protocol';
import { responsibleUserIdForActor } from '@openkit/protocol';
import { resolveWorkspaceAuthoritySnapshot } from '../auth/identity-port.js';
import {
  isAuthoritySnapshotUnavailable,
  isCurrentDeploymentAdministrator,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import {
  evaluatePolicyKernel,
  readThreadPolicyFacts,
  selectThreadBoundaries,
} from '../auth/policy-port.js';
import type { WorkspaceMembershipQuerySelector } from '../auth/workspace-membership-worker-read.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import type {
  AssistantOperationInvocationContext,
  OperationInvocationContext,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { type ClosedThreads, CORE_CALLER } from '../storage/storage-caller.js';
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

/** Reads the loaded resource Policy of one Workspace, limited to authors who are still current. */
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

/** Selects the human authors of the loaded Policy: a statement counts only while its author is current. */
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
  const authors = documents.flatMap((document) =>
    (document?.statements ?? []).flatMap((statement) =>
      statement.author.kind === 'human' ? [statement.author.id] : []
    )
  );
  return authors.length ? { extraUserIds: authors, includeAdminTokensForUserIds: authors } : {};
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
  if (!userId || audience.thread.visibility === 'server' || (entry.kind === 'worker' && !worker))
    return false;
  const policy = workspaceResourcePolicy(owner, workspaceId);
  if (!policy) return false;
  return (
    evaluatePolicyKernel(
      readThreadPolicyFacts({
        workspaceId,
        thread: audience.thread,
        ancestorThreadIds: audience.ancestorThreadIds,
        userId,
        administrator:
          entry.kind !== 'worker' && isCurrentDeploymentAdministrator(owner, entry.actor),
        personalWorkspaceId:
          audience.workspaceKind === 'personal'
            ? (resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.users[userId]
                ?.personalWorkspaceId ?? undefined)
            : undefined,
        actor:
          entry.kind === 'worker'
            ? {
                kind: 'agent',
                userId,
                agentId: worker!.agentId,
                processId: entry.lineage.launchId,
              }
            : { kind: 'user', userId },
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
): Promise<ClosedThreads | undefined> {
  const threadIds: string[] = [];
  const restrictedThreadIds: string[] = [];
  const unreadable: string[] = [];
  for (const workspaceId of workspaceIds) {
    const managed = managedThreadIds(owner, workspaceId);
    if (!managed) unreadable.push(workspaceId);
    if (!managed?.length) continue;
    const history = workspaceHistory(owner.dataRoot, workspaceId, CORE_CALLER);
    for (const audience of await listThreadFamilyAudiences(history, managed)) {
      restrictedThreadIds.push(audience.thread.id);
      if (!mayUseThread(owner, entry, workspaceId, audience, 'thread.read', worker))
        threadIds.push(audience.thread.id);
    }
  }
  return restrictedThreadIds.length || unreadable.length
    ? { threadIds, restrictedThreadIds, workspaceIds: unreadable }
    : undefined;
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
