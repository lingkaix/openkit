import type { KERNEL_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { responsibleUserIdForActor } from '@openkit/protocol';
import {
  assertKernelMutationRequestSize,
  boundedKernelResponse,
  executeLightAppAction,
  getLightAppForRead,
  type LightAppAction,
  lightAppsPort,
} from './generative-kernel/commands.js';
import { KernelCommandError } from './generative-kernel/errors.js';
import { resolveLightAppMeaning } from './generative-kernel/meaning.js';
import { kernelExecutionLineage, kernelOperationFailure } from './generative-operations.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import type { FamilyImplementations } from './operation-contract.js';
import type { KnowledgeRetrievalAccess } from './retrieval-knowledge-adapter.js';

type KernelFamily = FamilyImplementations<typeof KERNEL_OPERATION_DEFINITIONS>;
type RecordCreateContext = Parameters<KernelFamily['kernel.records.create']>[1];
type KernelDependencies = Pick<
  OperationInvocationDependencies,
  'store' | 'inflightCommands' | 'coreDb'
>;

/** Bind the same trusted execution identity for direct and exported record creates. */
function recordContext(
  dependencies: KernelDependencies,
  context: RecordCreateContext,
  workspaceId: string,
  requestId: string
) {
  return {
    store: dependencies.store!,
    inflightCommands: dependencies.inflightCommands!,
    dataRoot: kernelDataRoot(dependencies),
    workspaceId,
    requestId,
    actor: context.actorRef,
    ...kernelExecutionLineage(dependencies.store!, workspaceId, context),
  };
}

/** Called only by the admitted Action operation, never as a dynamically registered Core key. */
export async function executeLightAppActionOperation(
  dependencies: KernelDependencies,
  context: RecordCreateContext,
  action: LightAppAction,
  requestId: string,
  data: Record<string, unknown>
): Promise<{ id: string }> {
  try {
    if (context.scope.kind !== 'workspace' || context.scope.workspaceId !== action.workspaceId) {
      throw new KernelCommandError('access_denied', 'Workspace access denied.');
    }
    return await executeLightAppAction(
      {
        ...recordContext(dependencies, context, context.scope.workspaceId, requestId),
        recheckAdmission: context.recheckAdmission,
      },
      action,
      data
    );
  } catch (error) {
    kernelOperationFailure(error);
  }
}

/** Joins only executable behavior to the definition's exact operation keys. */
export function createKernelOperationImplementations(dependencies: KernelDependencies) {
  return {
    'kernel.apps.get': async (input, context) => {
      try {
        const dataRoot = kernelDataRoot(dependencies);
        const app = await getLightAppForRead(
          { dataRoot, workspaceId: input.workspaceId, recheckAdmission: context.recheckAdmission },
          input.appId
        );
        if (!app.schema?.references.length) return app;
        const output =
          context.kind === 'worker'
            ? context.lineage
            : context.kind === 'coordinator'
              ? context
              : context.queryContext;
        const access: KnowledgeRetrievalAccess = {
          store: dependencies.store!,
          coreDb: dependencies.coreDb,
          actor: context.actorRef,
          ...(context.kind === 'worker' ? {} : { requestActor: context.actor }),
          outputThreadId: output?.threadId,
          outputTurnId: output?.turnId,
        };
        if (context.kind === 'worker') {
          const userId = responsibleUserIdForActor(context.actorRef);
          const turn = dependencies.store!.getTurnById(context.lineage.turnId);
          if (
            !userId ||
            !turn.agentId ||
            dependencies.store!.getTurnLineage(turn)?.launchId !== context.lineage.launchId
          )
            throw new KernelCommandError('access_denied', 'Workspace access denied.');
          // The responsible human's Thread grants never substitute for the executing Agent.
          access.resourcePolicyActor = {
            kind: 'agent',
            userId,
            agentId: turn.agentId,
            processId: context.lineage.launchId,
          };
        }
        const response = {
          ...app,
          meaning: await Promise.all(
            app.schema.references.map((reference) =>
              resolveLightAppMeaning({ workspaceId: input.workspaceId, reference, access })
            )
          ),
        };
        return boundedKernelResponse(response);
      } catch (error) {
        kernelOperationFailure(error);
      }
    },
    'kernel.records.create': async (input, context) => {
      try {
        assertKernelMutationRequestSize(input);
        return await lightAppsPort.createRecord(
          recordContext(dependencies, context, input.workspaceId, input.requestId),
          input.appId,
          input.collection,
          input.schemaRevision,
          input.data
        );
      } catch (error) {
        kernelOperationFailure(error);
      }
    },
  } satisfies KernelFamily;
}

/** Requires the existing Kernel storage owner without creating substitute state. */
function kernelDataRoot(
  dependencies: Pick<OperationInvocationDependencies, 'store' | 'inflightCommands'>
): string {
  const dataRoot = dependencies.store?.getDataRoot();
  if (!dataRoot) throw new KernelCommandError('unavailable', 'Workspace storage is unavailable.');
  return dataRoot;
}
