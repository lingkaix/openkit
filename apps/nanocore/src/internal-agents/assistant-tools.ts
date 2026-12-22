import { type JsonOperationId, OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { uuidv5 } from '../generative-kernel/uuid.js';
import { createAssistantGenerativeTools } from '../generative-ui/internal-tools.js';
import type { AgentTool } from './internal-agent-loop.js';
import { createOperationTool } from './operation-tool.js';

/** Operations that the Assistant may run as the person who asked, in any conversation. */
const WORKSPACE_OPERATIONS = [
  'workspace.dashboard',
  'knowledge.ask',
  'workspace.create',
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
}

/** The fixed Tools of the Personal Assistant. Each one is a published operation. */
export function createAssistantTools(scope: AssistantToolScope): readonly AgentTool[] {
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

  return [
    ...WORKSPACE_OPERATIONS.map(operationTool),
    ...(scope.privateConversation ? PERSONAL_OPERATIONS : SHARED_OPERATIONS).map(operationTool),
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
  ];
}
