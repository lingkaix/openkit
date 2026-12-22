import type { PolicyDocumentV1 } from '@openkit/protocol';
import { responsibleUserIdForActor } from '@openkit/protocol';
import { resolveWorkspaceAuthoritySnapshot } from '../auth/identity-port.js';
import {
  isCurrentDeploymentAdministrator,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import { evaluatePolicyKernel, readThreadPolicyFacts } from '../auth/policy-port.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import type {
  AssistantOperationInvocationContext,
  OperationInvocationContext,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import type { ThreadAudience } from './history-operations.js';
import { getThreadAudience, workspaceHistory } from './work-history.js';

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
