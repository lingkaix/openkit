import { type JsonOperationId, OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { AssistantHandoff } from '@openkit/protocol';
import { uuidv5 } from '../generative-kernel/uuid.js';
import { createAssistantGenerativeTools } from '../generative-ui/internal-tools.js';
import type { ProposedHandoff } from '../runtime/assistant-handoff-operations.js';
import { createHandoffTools } from './handoff-tools.js';
import { createHistoryReader, type HistoryToolScope } from './history-tool.js';
import type { AgentTool } from './internal-agent-loop.js';
import { createOperationTool } from './operation-tool.js';
import { createSkillReadTool, type SkillToolScope } from './skill-tool.js';

/** Operations that the Assistant may run as the person who asked, in any conversation. */
const WORKSPACE_OPERATIONS = [
  'knowledge.ask',
  'workspace.create',
] as const satisfies JsonOperationId[];
/** The operations on a Goal that the model selects, the same ones that its Coordinator calls. */
const GOAL_OPERATIONS = [
  'goal.intent.revise',
  'goal.card.create',
  'goal.card.edit',
  'goal.card.cancel',
] as const satisfies readonly JsonOperationId[];

/** Personal Memory belongs to one person, so only the private conversation offers it. */
const PERSONAL_OPERATIONS = ['memory.ask', 'memory.tell'] as const satisfies JsonOperationId[];

/** What is told in a private conversation stays there, so only a shared one can give Knowledge. */
const SHARED_OPERATIONS = ['knowledge.tell'] as const satisfies JsonOperationId[];

/** What binds each call of a Tool. The model chooses none of it. */
export interface AssistantToolScope {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly privateConversation: boolean;
  /** Runs an operation with the current authority of the person. */
  readonly invoke: (id: JsonOperationId, value: unknown, signal: AbortSignal) => Promise<unknown>;
  /** History reader bindings for `thread.history.read`, when offered. */
  readonly history?: Omit<HistoryToolScope, 'turnId' | 'outputThreadId'> | undefined;
  /** Checks whether the person may propose work now and returns the receiving Workspace name. */
  readonly admitHandoff?:
    | ((handoff: AssistantHandoff, signal: AbortSignal) => Promise<string>)
    | undefined;
  /** Selected Skill bindings for `skill.read`, when offered. */
  readonly skill?: Omit<SkillToolScope, 'workspaceId'> | undefined;
}

/** The fixed Tools of one Personal Assistant run and the run-scoped state they collect. */
export interface AssistantToolset {
  readonly tools: readonly AgentTool[];
  /** Whether every earlier message shown by `thread.history.read` may still be used. */
  readonly mayStillUseHistory: (signal: AbortSignal) => Promise<boolean>;
  /** Work proposed by the Assistant during this run, or null. */
  readonly proposedHandoff: () => ProposedHandoff | null;
}

/**
 * The fixed Tools of the Personal Assistant, in the order of the accepted Tool set. Each one is a
 * published operation, or a reader or proposal bound to this run.
 */
export function createAssistantTools(scope: AssistantToolScope): AssistantToolset {
  const { workspaceId, threadId, turnId, invoke } = scope;
  /** Gives each accepted call its own command identity. */
  const requestId = (name: string, occurrence: number) =>
    uuidv5(JSON.stringify(['assistant-tool', turnId, name, occurrence]));

  const operationTool = (id: JsonOperationId): AgentTool =>
    createOperationTool(id, {
      bound: ['workspaceId', 'threadId', 'turnId', 'requestId', 'originThreadId'],
      values: (_id, occurrence) => ({
        workspaceId,
        threadId,
        turnId,
        requestId: requestId(id, occurrence),
      }),
      // A Goal lives in its own Thread, which is never the conversation itself.
      namesThread: id.startsWith('goal.'),
      invoke,
    });

  const historyReader = scope.history
    ? createHistoryReader({ ...scope.history, turnId, outputThreadId: threadId })
    : null;
  const handoff = scope.admitHandoff ? createHandoffTools(workspaceId, scope.admitHandoff) : null;
  const skillTool = scope.skill ? createSkillReadTool({ ...scope.skill, workspaceId }) : null;
  const optional = (tool: AgentTool | undefined) => (tool ? [tool] : []);
  return {
    tools: [
      operationTool('workspace.dashboard'),
      ...optional(historyReader?.tool),
      ...WORKSPACE_OPERATIONS.map(operationTool),
      ...(handoff?.tools ?? []),
      ...GOAL_OPERATIONS.map(operationTool),
      ...(scope.privateConversation ? PERSONAL_OPERATIONS : SHARED_OPERATIONS).map(operationTool),
      ...optional(skillTool ?? undefined),
      ...createAssistantGenerativeTools((id, value, { signal, toolOccurrence }) => {
        const fields = OPERATION_DEFINITIONS[id].inputSchema.shape;
        const bound = { workspaceId, threadId, turnId, requestId: requestId(id, toolOccurrence) };
        return invoke(
          id,
          {
            ...(value as Record<string, unknown>),
            ...Object.fromEntries(Object.entries(bound).filter(([field]) => field in fields)),
          },
          signal
        );
      }),
    ],
    mayStillUseHistory: (signal) =>
      historyReader ? historyReader.mayStillUse(signal) : Promise.resolve(true),
    proposedHandoff: () => handoff?.proposed() ?? null,
  };
}
