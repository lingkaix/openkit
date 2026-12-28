import { listGates } from '../history/gate.js';
import { getTurn, workspaceHistory } from '../history/work-history.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { publicOperationActor } from '../operation-contract.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { projectTask } from '../turns/task-projection.js';
import type { TurnAdmission } from '../turns/turn-admission.js';
import { projectProductTurn } from '../turns/turn-error-presentation.js';
import { createTurnSteering, type SteerDeliveries } from '../turns/turn-steer.js';
import { createWorkerOutcomeDelivery } from '../turns/worker-outcome-delivery.js';
import type { CoreModule, CoreServices } from './core-module.js';
import { authorityOf } from './history.js';

/** Turn commands: they join History, the Agents, Worker execution and the Assistants. */
export function createTurnsModule(
  services: CoreServices,
  admission: TurnAdmission,
  assistantTurns: AssistantTurns,
  execution: TurnExecution | undefined,
  steerDeliveries: SteerDeliveries
): CoreModule {
  const steerTurn = createTurnSteering(services, {
    assistantTurns,
    execution,
    inFlight: steerDeliveries,
  });
  const delivery = execution && createWorkerOutcomeDelivery(services, admission, execution);
  const { dataRoot } = services;
  const evaluate = authorityOf(services);
  return {
    owner: 'Turn commands',
    ...(delivery ? { start: delivery.start, stop: delivery.stop } : {}),
    operations: {
      'turn.start': async (input, context) => {
        const { id } = await admission.start('turn.start', input, context);
        const history = workspaceHistory(dataRoot, input.workspaceId, context.caller);
        return projectProductTurn(await getTurn(history, id));
      },
      'task.start': async (input, context) => {
        const { workspaceId, threadId } = input;
        const { id } = await admission.start('task.start', input, context);
        const history = workspaceHistory(dataRoot, workspaceId, context.caller);
        return projectTask(history, await getTurn(history, id), async () => {
          const actor = publicOperationActor(context);
          const actorAuthority = await evaluate({
            actor,
            workspaceId,
            policyOperation: 'approval.respond',
          });
          const gates = await listGates(
            dataRoot,
            await workspaceTarget(dataRoot, workspaceId, {
              access: 'read',
              signal: context.signal,
            }),
            workspaceId,
            { actorId: actor.userId, actorAuthority, reader: context.caller },
            { threadIds: [threadId], state: 'pending' }
          );
          return gates.some(({ raisingTurnId }) => raisingTurnId === id);
        });
      },
      'task.steer': steerTurn,
      'turn.interrupt': async (input, context) => {
        await admission.interrupt(input, context);
        const history = workspaceHistory(dataRoot, input.workspaceId, context.caller);
        return projectProductTurn(await getTurn(history, input.turnId));
      },
    },
  };
}
