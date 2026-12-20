import { ThreadSchema, workspaceIdForOwner } from '@openkit/protocol';
import { evaluatePolicyKernel, selectThreadBoundaries } from '../policy/workspace-access.js';
import type { authorizeWorkspace, requireThreadAudience } from './operation-authorizer.js';
import { readThreadPolicyAncestors } from './thread-policy-ancestors.js';

export { evaluatePolicyKernel, selectThreadBoundaries };

type AudienceCheck = typeof requireThreadAudience;
type Thread = import('zod').infer<typeof ThreadSchema>;
type ThreadPolicyActor = Extract<
  Parameters<typeof evaluatePolicyKernel>[0],
  { readonly thread: unknown }
>['thread']['actor'];

/** P05: current Workspace authorization and exact Thread audience checks. */
export interface PolicyPort {
  authorizeWorkspace(
    actor: Parameters<typeof authorizeWorkspace>[1],
    workspaceId: Parameters<typeof authorizeWorkspace>[2],
    access: Parameters<typeof authorizeWorkspace>[3]
  ): ReturnType<typeof authorizeWorkspace>;
  checkThreadAudience(
    entry: Parameters<AudienceCheck>[2],
    workspaceId: Parameters<AudienceCheck>[3],
    threadId: Parameters<AudienceCheck>[4],
    operation: Parameters<AudienceCheck>[5],
    retained: Parameters<AudienceCheck>[6]
  ): ReturnType<AudienceCheck>;
}

/** Collects validated native Thread facts; the shared Kernel alone evaluates them. */
export function readThreadPolicyFacts(input: {
  readonly thread: Thread;
  readonly workspaceId: string;
  readonly userId: string;
  readonly administrator: boolean;
  readonly personalWorkspaceId?: string | undefined;
  readonly policy: unknown;
  readonly operation: string;
  readonly actor?: ThreadPolicyActor | undefined;
  /** Same-Workspace ancestors restored by the native Thread reader, nearest first. */
  readonly ancestorThreadIds?: readonly string[];
  /** Exact current native MCP conditions; these ids can only restrict Tool use. */
  readonly toolProhibitions?: readonly string[];
}): Extract<Parameters<typeof evaluatePolicyKernel>[0], { readonly thread: unknown }> {
  if (
    !input.userId ||
    !ThreadSchema.safeParse(input.thread).success ||
    input.thread.visibility === 'server' ||
    input.thread.owner.kind !== 'workspace' ||
    workspaceIdForOwner(input.thread.owner) !== input.workspaceId ||
    (input.actor && input.actor.userId !== input.userId)
  )
    throw new Error('Thread authorization requires exact current audience and actor facts.');
  const ancestors = input.ancestorThreadIds ?? [];
  if (
    (input.thread.parentThreadId ?? undefined) !== ancestors[0] ||
    new Set([input.thread.id, ...ancestors]).size !== ancestors.length + 1
  )
    throw new Error('Thread Policy lineage is unavailable.');
  return {
    thread: {
      workspaceId: input.workspaceId,
      actor: input.actor ?? { kind: 'user', userId: input.userId },
      administrator: input.administrator,
      visibility: input.thread.visibility,
      privateOwnerUserId: input.thread.privateOwnerUserId,
      personalWorkspaceId: input.personalWorkspaceId,
      policy: input.policy,
      resource: { family: 'thread', id: input.thread.id, ancestors },
      operation: input.operation,
      toolProhibitions: input.toolProhibitions ?? [],
    },
  };
}

/** Pure Policy Kernel Thread visibility predicate shared by Main and Storage Read Worker projections. */
export function evaluateThreadVisibility(input: {
  readonly thread: Thread;
  readonly workspaceId: string;
  readonly userId: string | undefined;
  readonly administratorEligible?: boolean | undefined;
  readonly personalWorkspaceId?: string | undefined;
  readonly policy: unknown;
  readonly operation?: string | undefined;
  readonly actor?: ThreadPolicyActor | undefined;
  readonly getThread?: ((workspaceId: string, threadId: string) => Thread) | undefined;
}): boolean {
  if (!input.userId) return false;
  try {
    if (input.thread.owner.kind !== 'workspace') return false;
    if (workspaceIdForOwner(input.thread.owner) !== input.workspaceId) return false;
    return (
      evaluatePolicyKernel(
        readThreadPolicyFacts({
          thread: input.thread,
          ancestorThreadIds: readThreadPolicyAncestors(
            input.getThread ? { getThread: input.getThread } : {},
            input.thread
          ),
          workspaceId: input.workspaceId,
          userId: input.userId,
          administrator: Boolean(input.administratorEligible),
          personalWorkspaceId: input.personalWorkspaceId,
          operation: input.operation ?? 'thread.read',
          policy: input.policy,
          actor: input.actor,
        })
      ).effect === 'allow'
    );
  } catch {
    return false;
  }
}
