import type { TurnSandboxDrain, TurnStartWait } from '@openkit/app-api-schemas';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { resolveWorkspaceAuthoritySnapshot } from '../auth/workspace-membership-context.js';
import type { AttentionSource } from '../entry/attention.js';
import { configuredAgents } from '../history/actor-names.js';
import { type CapturedCall, settleInterruptedCommands } from '../history/approved-commands.js';
import { registerArtifactFileRoutes } from '../history/artifact-file-routes.js';
import { createArtifactOperations } from '../history/artifact-operations.js';
import { createReviewFollowUp } from '../history/artifact-review-follow-up.js';
import { settleEndedTurnGates, startGateExpirySweep } from '../history/gate.js';
import { deliverOutcomes, recoverOutcomes } from '../history/gate-delivery.js';
import { artifactReviewAttention, pendingRequestAttention } from '../history/history-attention.js';
import { searchHistory } from '../history/history-search.js';
import {
  createCommandIntentCheck,
  createPendingRequestOperationImplementations,
  type EvaluateGateActorAuthority,
  passesCommandIntentCheck,
} from '../history/pending-request-operations.js';
import { readRestoredEarlierDirectory } from '../history/restored-earlier-directory.js';
import { mayUseThread } from '../history/thread-access.js';
import { createThreadDashboard } from '../history/thread-dashboard.js';
import { createThreadOperations } from '../history/thread-operations.js';
import { type ReferenceAudience, registerTurnEventRoutes } from '../history/turn-event-routes.js';
import { createTurnOperations, type ReadTurnExecutionFacts } from '../history/turn-operations.js';
import { registerTurnOutcomeRoutes } from '../history/turn-outcome-routes.js';
import { getThreadAudience, mayReadItem, workspaceHistory } from '../history/work-history.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { requireScopedPolicy } from '../policy/admitted-document.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
} from '../policy/operation-authorizer.js';
import type { LiveTurnSandboxDrainInput } from '../runtime/execution-turn-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import type { TurnAdmission } from '../turns/turn-admission.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Reads the current Gate authority inside a request admitted by Core. */
export function authorityOf({ admission, dataRoot }: CoreServices): EvaluateGateActorAuthority {
  return ({ actor, workspaceId, policyOperation }) => ({
    isDeploymentAdministrator: isCurrentDeploymentAdministrator(admission, actor),
    policyPermits:
      authorizeWorkspace(admission, actor, workspaceId, { mutating: true, policyOperation }) !==
      null,
    policyVersionId: policyVersion(dataRoot, workspaceId),
  });
}

/** History: Threads, Turns, Items, their events, and the requests that wait for a person. */
export function createHistoryModule(
  services: CoreServices,
  readTurnExecutionFacts: ReadTurnExecutionFacts,
  capturedCall: CapturedCall,
  turnAdmission: TurnAdmission,
  itemsOnTheirWay: () => readonly string[],
  startWait: (turnId: string) => TurnStartWait | null,
  sandboxDrain: (
    input: LiveTurnSandboxDrainInput,
    signal?: AbortSignal
  ) => Promise<TurnSandboxDrain | null>,
  readWorkspaceConnectedChannels?: (workspaceId: string) => Promise<readonly string[] | null>
): CoreModule & { readonly attention: AttentionSource } {
  const { admission, dataRoot, fileAdmission } = services;
  const mayReadReference: ReferenceAudience = (item, { workspaceId, caller }) =>
    mayReadItem(workspaceHistory(dataRoot, workspaceId, caller), item.id);
  const evaluate = authorityOf(services);
  const checkCommandIntent = createCommandIntentCheck(services.commandIntentChecks);
  const attention: AttentionSource = async (request) => {
    const { workspaceId } = request;
    const actor = publicOperationActor(request.context);
    const inbox =
      actor.kind === 'token' &&
      actor.tokenId &&
      resolveWorkspaceAuthoritySnapshot(dataRoot)?.tokensById[actor.tokenId]?.principalRef?.channel;
    // Admission allowed this Token to read attention, not to act on a request. Only the
    // responsible person's requests can reach an inbox, even for an administrator.
    if (inbox) {
      return pendingRequestAttention(
        dataRoot,
        request,
        {
          actorId: actor.userId,
          actorAuthority: {
            isDeploymentAdministrator: false,
            policyPermits: true,
            policyVersionId: policyVersion(dataRoot, workspaceId),
          },
        },
        async () => false
      );
    }
    const actorAuthority = await evaluate({
      actor,
      workspaceId,
      policyOperation: 'approval.respond',
    });
    return [
      ...(actorAuthority.policyPermits
        ? await pendingRequestAttention(
            dataRoot,
            request,
            { actorId: actor.userId, actorAuthority, reader: request.context.caller },
            (gate) => passesCommandIntentCheck(() => checkCommandIntent(gate, actor))
          )
        : []),
      ...(authorizeWorkspace(admission, actor, workspaceId, {
        mutating: true,
        policyOperation: 'review.apply',
      }) !== null
        ? await artifactReviewAttention(dataRoot, request)
        : []),
    ];
  };
  const permits = (
    context: AdmittedOperationContext,
    workspaceId: string,
    policyOperation: NonNullable<Parameters<typeof authorizeWorkspace>[3]['policyOperation']>,
    mutating: boolean
  ) =>
    authorizeWorkspace(admission, publicOperationActor(context), workspaceId, {
      mutating,
      policyOperation,
    }) !== null;
  const expiry = { stop: () => {} };
  return {
    owner: 'History',
    operations: {
      ...createArtifactOperations(
        dataRoot,
        fileAdmission,
        createReviewFollowUp(services, turnAdmission)
      ),
      ...createThreadOperations(dataRoot, {
        mayReadReference,
        attention,
        itemsOnTheirWay,
        readWorkspaceConnectedChannels,
        mayRead: (context, workspaceId, policyOperation) =>
          permits(context, workspaceId, policyOperation, false),
        configuredAgents: () => configuredAgents(services.runtimeConfig.current()),
        readEarlierDirectory: async (context, workspaceId, thread) => {
          if (context.caller.kind !== 'user' || thread.status !== 'active') return undefined;
          const workspace = resolveWorkspaceAuthoritySnapshot(dataRoot)?.workspaces[workspaceId];
          if (
            workspace?.lifecycleState !== 'active' ||
            workspace.generation === null ||
            workspace.generation <= 1
          ) {
            return undefined;
          }
          if (!permits(context, workspaceId, 'turn.run', true)) return undefined;
          return readRestoredEarlierDirectory(
            services,
            {
              workspaceId,
              threadId: thread.id,
              responsibleUserId: context.caller.userId,
              history: {
                ...workspaceHistory(dataRoot, workspaceId, context.caller),
                signal: context.signal,
              },
              mayStartInThread: async () => {
                const audience = await getThreadAudience(
                  workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
                  thread.id
                );
                return (
                  audience !== null &&
                  mayUseThread(
                    { dataRoot, runtimeConfig: services.runtimeConfig },
                    { kind: 'public', actor: publicOperationActor(context) },
                    workspaceId,
                    audience,
                    'turn.run'
                  )
                );
              },
            },
            context.signal
          );
        },
      }),
      'thread.dashboard': createThreadDashboard({
        dataRoot,
        runtimeConfig: services.runtimeConfig,
        attention,
        may: (context, workspaceId, permission) =>
          permits(context, workspaceId, permission, !permission.endsWith('.read')),
        mayApprove: (context, gate) =>
          passesCommandIntentCheck(() => checkCommandIntent(gate, publicOperationActor(context))),
        startWait,
        sandboxDrain,
      }),
      ...createTurnOperations(dataRoot, readTurnExecutionFacts),
      ...createPendingRequestOperationImplementations({
        dataRoot,
        resolveWorkspaceTarget: (workspaceId) => workspaceTarget(dataRoot, workspaceId),
        evaluateActorAuthority: evaluate,
        checkCommandIntent,
        capturedCall,
      }),
    },
    attention,
    search: searchHistory(dataRoot),
    routes: (app) => {
      registerArtifactFileRoutes({ app, owner: admission, fileAdmission });
      registerTurnEventRoutes({ app, owner: admission, mayReadReference });
      registerTurnOutcomeRoutes({ app, owner: admission });
    },
    recover: async () => {
      await settleInterruptedCommands(dataRoot);
      await settleEndedTurnGates(dataRoot);
      await recoverOutcomes(dataRoot);
    },
    start: () => {
      expiry.stop = startGateExpirySweep({
        dataRoot,
        listWorkspaceTargets: () => activeWorkspaceTargets(dataRoot),
        onExpired: ({ workspaceId, threadId }) => deliverOutcomes(dataRoot, workspaceId, threadId),
        onError: (error) => console.warn('Expired requests could not be closed.', error),
      }).stop;
    },
    stop: async () => expiry.stop(),
  };
}

/** Identifies the Policy that is in force for one Workspace. */
export function policyVersion(dataRoot: string, workspaceId: string): string {
  const { serverHead, workspaceHead } = requireScopedPolicy(dataRoot, workspaceId);
  return sha256CanonicalJson({ server: serverHead, workspace: workspaceHead });
}
