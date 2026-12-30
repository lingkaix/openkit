import type { GOAL_OPERATION_DEFINITIONS, OperationInput } from '@openkit/app-api-schemas';
import type { CoreClient, GetArtifactResponse } from '@openkit/core-client';
import { ApiCallError, createRequestId } from '@openkit/core-client';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useCoreClient } from '../../app/core-client';
import { accountGeneration } from '../account/generation';
import { useAccountCredentials, useAccountIdentity } from '../account/session';
import { workspaceKeys } from '../workspace/data';
import {
  type GoalAgentChoice,
  type GoalCard,
  type GoalDelegationProposal,
  type GoalDelegationRecord,
  type GoalRecord,
  type GoalSettings,
  type GoalView,
  withGoalContainer,
} from './goal-authority';

export { useCurrentWorkspaceId } from '../chat/data';
export type { GoalCard, GoalDelegationRecord, GoalRecord, GoalSettings, GoalView };
/** One server-owned, version-keyed Artifact Review projection. */
export type ArtifactReview = Awaited<
  ReturnType<CoreClient['operations']['artifact.review-list']>
>['reviews'][number];
/** Public decision input accepted by the exact Artifact Review endpoint. */
export type ArtifactReviewDecisionInput = Omit<
  Parameters<CoreClient['operations']['artifact.review.decide']>[0],
  'workspaceId' | 'artifactId' | 'artifactVersion'
>;

/** Query identity follows the ordinary Coordinator Thread and retains Artifact Review ownership. */
export const goalKeys = {
  view: (workspaceId: string, threadId: string) => ['goal', workspaceId, threadId] as const,
  artifact: (workspaceId: string, artifactId: string) =>
    ['artifact', workspaceId, artifactId] as const,
  reviews: (workspaceId: string, artifactId: string) =>
    ['artifact-reviews', workspaceId, artifactId] as const,
};
const EMPTY_AGENTS: readonly GoalAgentChoice[] = [];

/** Lists enabled Worker agents available in one Workspace for explicit Goal permission selection. */
export function useGoalWorkspaceAgents(workspaceId: string | null, enabled: boolean) {
  const client = useCoreClient();
  const hasOp = typeof client.operations?.['workspace.resources'] === 'function';
  const query = useQuery<readonly GoalAgentChoice[]>({
    queryKey: ['goal-workspace-agents', workspaceId ?? ''],
    enabled: enabled && Boolean(workspaceId) && hasOp,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await client.operations['workspace.resources'](
        { workspaceId: workspaceId as string },
        { signal }
      );
      return response.agents
        .filter((agent) => agent.status === 'enabled' && agent.id !== 'goal-coordinator')
        .map((agent) => ({ id: agent.id, name: agent.name }));
    },
  });
  return {
    agents: query.data ?? EMPTY_AGENTS,
    isLoading: hasOp && enabled && Boolean(workspaceId) && query.isPending,
    isError: query.isError,
    refetch: () => void query.refetch(),
  };
}

/**
 * Resolves the signed-in user ID and deployment-administrator capability for Goal authority gating.
 * Fails closed (`userId: null`, `isAdministrator: false`) whenever identity or credentials are
 * pending, errored, or unverified so non-authorized readers never see privileged controls or links.
 */
export function useGoalViewerAuthority(
  enabled: boolean,
  checkAdministrator: boolean
): { readonly userId: string | null; readonly isAdministrator: boolean } {
  const client = useCoreClient();
  const identity = useAccountIdentity();
  const hasCallerRead = typeof client.operations?.['caller.read'] === 'function';
  const hasCredentialList = typeof client.operations?.['credential.list'] === 'function';
  const fallbackCaller = useQuery<{
    readonly userId: string;
    readonly kind: 'local' | 'session' | 'token' | null;
  }>({
    queryKey: ['goal-viewer-caller', accountGeneration()],
    enabled: enabled && !identity.isSuccess && !identity.isError && hasCallerRead,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const caller = await client.operations['caller.read']({}, { signal });
      return { userId: caller.userId, kind: caller.credential?.kind ?? null };
    },
  });
  const caller = identity.isSuccess
    ? { userId: identity.data.userId, kind: identity.data.kind }
    : !identity.isError && fallbackCaller.isSuccess
      ? fallbackCaller.data
      : null;
  const { current: credentials } = useAccountCredentials(
    enabled &&
      checkAdministrator &&
      hasCredentialList &&
      caller !== null &&
      caller.kind !== null &&
      caller.kind !== 'local'
  );
  if (!caller) return { userId: null, isAdministrator: false };
  return {
    userId: caller.userId,
    isAdministrator: caller.kind === 'local' || credentials?.canManageServerCredentials === true,
  };
}

/**
 * Resolves the signed-in user ID for Goal authority gating. Fails closed (`null`) whenever identity
 * is pending, errored, or unverified so non-responsible readers never see permission controls.
 */
export function useGoalViewerUserId(enabled: boolean): string | null {
  return useGoalViewerAuthority(enabled, false).userId;
}

/** Reads only current owner projections; reading never proposes or admits work. */
export function useGoalView(workspaceId: string | null, threadId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: goalKeys.view(workspaceId ?? '', threadId),
    queryFn: async () => {
      const generation = accountGeneration();
      const view = await client.operations['goal.read']({
        workspaceId: workspaceId!,
        threadId,
      });
      if (generation !== accountGeneration()) {
        throw new Error('Discarded an earlier account response.');
      }
      return view;
    },
    enabled: Boolean(workspaceId && threadId),
    refetchInterval: 5000,
    refetchIntervalInBackground: false,
  });
}
export interface CreateGoalResult {
  readonly view: GoalView;
  readonly permissionGrantFailed: boolean;
}

/**
 * Creates a Goal without delegation first so Core assigns the authoritative Goal ID, then applies
 * any explicitly chosen Coordinator permission via `goal.intent.revise` using Core's returned ID.
 * If the permission step fails, returns the created Goal view with `permissionGrantFailed: true`
 * so the caller opens the Goal and directs the person to grant permission on the page.
 */
export async function createGoalWithOptionalPermission(
  client: CoreClient,
  input: {
    readonly workspaceId: string;
    readonly intent: string;
    readonly originThreadId?: string;
    readonly createRequestId: string;
    readonly reviseRequestId: string;
    readonly delegation?: GoalDelegationProposal;
  }
): Promise<CreateGoalResult> {
  const created = await client.operations['goal.create']({
    workspaceId: input.workspaceId,
    requestId: input.createRequestId,
    intent: input.intent,
    ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
  });
  const goal = created.goal;
  if (!goal || !input.delegation) {
    return { view: created, permissionGrantFailed: false };
  }
  if (!goal.goalId) {
    return { view: created, permissionGrantFailed: true };
  }
  try {
    const revised = await client.operations['goal.intent.revise']({
      workspaceId: input.workspaceId,
      threadId: goal.threadId,
      goalId: goal.goalId,
      intent: goal.intent,
      expectedRevision: goal.intentRevision,
      delegation: withGoalContainer(input.delegation, input.workspaceId, goal.goalId),
      requestId: input.reviseRequestId,
    });
    return { view: revised, permissionGrantFailed: false };
  } catch {
    return { view: created, permissionGrantFailed: true };
  }
}

/** Two-step Goal creation with stable retry identity so repeats never create a second Goal. */
export function useCreateGoal(workspaceId: string, originThreadId?: string) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const createSlot = useRef<{ signature: string; id: string } | null>(null);
  const reviseSlot = useRef<{ signature: string; id: string } | null>(null);
  return useMutation({
    mutationFn: async (input: {
      readonly intent: string;
      readonly delegation?: GoalDelegationProposal;
    }): Promise<CreateGoalResult> => {
      const createSignature = JSON.stringify({
        workspaceId,
        intent: input.intent,
        originThreadId,
      });
      if (createSlot.current?.signature !== createSignature) {
        createSlot.current = { signature: createSignature, id: createRequestId() };
      }
      const reviseSignature = JSON.stringify({
        workspaceId,
        intent: input.intent,
        originThreadId,
        delegation: input.delegation,
      });
      if (reviseSlot.current?.signature !== reviseSignature) {
        reviseSlot.current = { signature: reviseSignature, id: createRequestId() };
      }
      return createGoalWithOptionalPermission(client, {
        workspaceId,
        intent: input.intent,
        ...(originThreadId ? { originThreadId } : {}),
        createRequestId: createSlot.current.id,
        reviseRequestId: reviseSlot.current.id,
        ...(input.delegation ? { delegation: input.delegation } : {}),
      });
    },
    onSuccess: (result) => {
      createSlot.current = null;
      reviseSlot.current = null;
      if (result.view.goal) {
        cache.setQueryData(goalKeys.view(workspaceId, result.view.goal.threadId), result.view);
      }
    },
  });
}

type Command =
  | Exclude<keyof typeof GOAL_OPERATION_DEFINITIONS, 'goal.read' | 'goal.graph' | 'goal.create'>
  | 'approval.respond';
type GoalCommandInput = {
  [K in Command]: { operation: K; input: Omit<OperationInput<K>, 'requestId'> };
}[Command];
/** A read after a lost reply cannot establish which request wrote the state. */
export function isConfirmedGoalCommandRefusal(error: unknown): error is ApiCallError {
  return error instanceof ApiCallError && error.status >= 400 && error.status < 500;
}

/** Keeps one exact command identity through uncertain retries and installs the returned owner view. */
export function useGoalCommand(workspaceId: string, threadId: string) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const pending = useRef<{ signature: string; requestId: string } | null>(null);
  const [unconfirmedAt, setUnconfirmedAt] = useState<number | null>(null);
  const mutation = useMutation({
    mutationFn: async (command: GoalCommandInput): Promise<GoalView | null> => {
      const signature = JSON.stringify(command);
      if (pending.current?.signature !== signature)
        pending.current = { signature, requestId: createRequestId() };
      const result = await client.operations[command.operation]({
        ...command.input,
        requestId: pending.current.requestId,
      } as never);
      return command.operation === 'approval.respond' ? null : (result as GoalView);
    },
    onError: (error) => {
      setUnconfirmedAt(
        isConfirmedGoalCommandRefusal(error)
          ? null
          : (cache.getQueryState(goalKeys.view(workspaceId, threadId))?.dataUpdatedAt ?? 0)
      );
    },
    onSuccess: (view) => {
      setUnconfirmedAt(null);
      pending.current = null;
      if (view) {
        cache.setQueryData(goalKeys.view(workspaceId, view.goal?.threadId ?? threadId), view);
      }
      void cache.invalidateQueries({ queryKey: goalKeys.view(workspaceId, threadId) });
    },
  });
  // Repeat the original inputs and completion handlers even if a read changed the form.
  const handlers = useRef<Parameters<typeof mutation.mutate>[1]>(undefined);
  const mutate: typeof mutation.mutate = (command, callbacks) => {
    handlers.current = callbacks;
    mutation.mutate(command, callbacks);
  };
  return {
    ...mutation,
    mutate,
    retry: () => {
      if (mutation.variables) mutation.mutate(mutation.variables, handlers.current);
    },
    isUnconfirmed: unconfirmedAt !== null,
    unconfirmedAt,
    leaveUnconfirmed: () => {
      pending.current = null;
      setUnconfirmedAt(null);
      mutation.reset();
    },
  };
}
/** Load one artifact for the review surface. */
export function useArtifact(workspaceId: string | null, artifactId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: goalKeys.artifact(workspaceId ?? '', artifactId),
    queryFn: (): Promise<GetArtifactResponse> =>
      client.operations['artifact.read']({ workspaceId: workspaceId as string, artifactId }),
    enabled: Boolean(workspaceId && artifactId),
  });
}

/** List version-keyed Artifact Reviews for one artifact. */
export function useArtifactReviews(workspaceId: string | null, artifactId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: goalKeys.reviews(workspaceId ?? '', artifactId),
    queryFn: async () =>
      (
        await client.operations['artifact.review-list']({
          workspaceId: workspaceId as string,
          artifactId,
        })
      ).reviews,
    enabled: Boolean(workspaceId && artifactId),
  });
}

/** Identifies contract-defined refusal before any Review or follow-up effect. */
function reviewCommandRefused(error: unknown) {
  return (
    error instanceof ApiCallError &&
    ['conflict', 'thread_busy', 'invalid_request', 'forbidden', 'not_found', 'stale'].includes(
      error.code ?? ''
    )
  );
}

/** Submit one exact decision, retaining its identity until an authoritative outcome or refusal. */
export function useSubmitArtifactReview(
  workspaceId: string,
  artifactId: string,
  artifactVersion: number
) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const pending = useRef<{ signature: string; requestId: string } | null>(null);
  const mutationKey = ['artifact.review.decide', workspaceId, artifactId, artifactVersion];
  const inFlight = useIsMutating({ mutationKey });
  const mutation = useMutation({
    mutationKey,
    retry: false,
    mutationFn: (input: ArtifactReviewDecisionInput) => {
      const signature = JSON.stringify({ workspaceId, artifactId, artifactVersion, input });
      if (pending.current && pending.current.signature !== signature)
        throw new Error('Inspect or retry the unconfirmed Review decision before changing it.');
      pending.current ??= { signature, requestId: input.requestId ?? createRequestId() };
      return client.operations['artifact.review.decide']({
        workspaceId,
        artifactId,
        artifactVersion,
        ...input,
        requestId: pending.current.requestId,
      });
    },
    onError: (error) => {
      if (reviewCommandRefused(error)) pending.current = null;
    },
    onSuccess: async () => {
      pending.current = null;
      await queryClient.invalidateQueries({ queryKey: goalKeys.reviews(workspaceId, artifactId) });
      await queryClient.invalidateQueries({ queryKey: workspaceKeys.attention(workspaceId) });
    },
  });
  return {
    ...mutation,
    isPending: mutation.isPending || inFlight > 0,
    isUncertain: mutation.isError && !reviewCommandRefused(mutation.error),
  };
}

/** Records an exact candidate choice with one request identity retained through uncertain retry. */
export function useSelectArtifactCandidate(
  workspaceId: string,
  artifactId: string,
  artifactVersion: number,
  contentDigest: string
) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const pending = useRef<{ signature: string; requestId: string } | null>(null);
  const mutation = useMutation({
    retry: false,
    mutationFn: (reason: string | undefined) => {
      const signature = JSON.stringify({
        workspaceId,
        artifactId,
        artifactVersion,
        contentDigest,
        reason,
      });
      if (pending.current && pending.current.signature !== signature)
        throw new Error('Inspect or retry the unconfirmed candidate choice before changing it.');
      pending.current ??= { signature, requestId: createRequestId() };
      return client.operations['artifact.review.select']({
        workspaceId,
        artifactId,
        artifactVersion,
        contentDigest,
        requestId: pending.current.requestId,
        ...(reason ? { reason } : {}),
      });
    },
    onError: (error) => {
      if (reviewCommandRefused(error)) pending.current = null;
    },
    onSuccess: async () => {
      pending.current = null;
      await cache.refetchQueries({
        queryKey: goalKeys.reviews(workspaceId, artifactId),
        exact: true,
      });
    },
  });
  return { ...mutation, isUncertain: mutation.isError && !reviewCommandRefused(mutation.error) };
}
