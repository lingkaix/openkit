import {
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  operationModelInput,
} from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import { uuidv5 } from '../generative-kernel/uuid.js';
import { createAssistantGenerativeTools } from '../generative-ui/internal-tools.js';
import { OperationError } from '../operation-error.js';
import type { AgentTool, AgentToolResult } from './internal-agent-loop.js';
import { redactInternalAgentText } from './redaction.js';

const MAX_RESULT_BYTES = 64 * 1024;

/** Operations that the Assistant may run as the person who asked, in any conversation. */
const WORKSPACE_OPERATIONS = [
  'workspace.dashboard',
  'knowledge.ask',
  'knowledge.tell',
  'workspace.create',
  'goal.intent.revise',
  'goal.card.create',
  'goal.card.edit',
  'goal.card.cancel',
] as const satisfies readonly JsonOperationId[];

/** Personal Memory belongs to one person, so only the private conversation offers it. */
const PERSONAL_OPERATIONS = ['memory.ask', 'memory.tell'] as const satisfies JsonOperationId[];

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

  const operationTool = (id: JsonOperationId): AgentTool => {
    const definition = OPERATION_DEFINITIONS[id];
    const fields = definition.inputSchema.shape;
    const base = operationModelInput(definition.inputSchema, [
      'workspaceId',
      'threadId',
      'turnId',
      'requestId',
      'originThreadId',
    ]);
    // A Goal lives in its own Thread, which is never the conversation itself.
    const namesThread = id.startsWith('goal.') && 'threadId' in fields;
    const schema = (
      namesThread ? base.safeExtend({ targetThreadId: fields.threadId as z.ZodType }) : base
    ).strict();
    const { $schema: _schema, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' });
    return {
      name: id,
      description: definition.description,
      inputSchema,
      async execute(value, { signal, toolOccurrence }) {
        signal.throwIfAborted();
        const parsed = schema.safeParse(value);
        if (!parsed.success) return failed({ code: 'invalid_tool_input' });
        const { targetThreadId, ...given } = parsed.data as Record<string, unknown>;
        const bound = {
          workspaceId,
          threadId: namesThread ? targetThreadId : threadId,
          turnId,
          requestId: requestId(id, toolOccurrence),
        };
        try {
          return succeeded(
            await invoke(
              id,
              {
                ...given,
                ...Object.fromEntries(Object.entries(bound).filter(([field]) => field in fields)),
              },
              signal
            )
          );
        } catch (error) {
          signal.throwIfAborted();
          logRedactedErrorCause('assistant_tool_failed', error);
          return failed({
            code: error instanceof OperationError ? error.code : 'tool_unavailable',
            message: definition.mutating
              ? 'Inspect the current state before you try again. A missing result does not prove that nothing happened.'
              : 'The operation gave no result.',
          });
        }
      },
    };
  };

  return [
    ...WORKSPACE_OPERATIONS.map(operationTool),
    ...(scope.privateConversation ? PERSONAL_OPERATIONS.map(operationTool) : []),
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

const failed = (value: { code: string; message?: string }): AgentToolResult => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

/** A result that is too large, or that holds something like a credential, is not shown. */
function succeeded(value: unknown): AgentToolResult {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) > MAX_RESULT_BYTES || redactInternalAgentText(text) !== text
    ? failed({
        code: 'tool_result_unavailable',
        message: 'The operation ran, but its result cannot be shown here.',
      })
    : { isError: false, content: [{ type: 'text', text }] };
}
