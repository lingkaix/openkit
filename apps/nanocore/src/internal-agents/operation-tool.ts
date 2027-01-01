import {
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  operationModelInput,
} from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { z } from 'zod';
import { redactInternalAgentText } from '../lib/redaction.js';
import { OperationError } from '../operation-error.js';
import { formatToolInputError } from '../tool-input.js';
import type { AgentTool, AgentToolResult } from './internal-agent-loop.js';

const MAX_RESULT_BYTES = 64 * 1024;
const operationToolSchemas = new Map<string, z.ZodObject>();

function operationToolSchema(
  id: JsonOperationId,
  bound: readonly string[],
  namesThread: boolean
): z.ZodObject {
  const key = `${id}\0${namesThread ? '1' : '0'}\0${[...bound].sort().join(',')}`;
  const cached = operationToolSchemas.get(key);
  if (cached) return cached;
  const definition = OPERATION_DEFINITIONS[id];
  const fields = definition.inputSchema.shape;
  const base = operationModelInput(definition.inputSchema, [...bound]);
  const schema = (
    namesThread && 'threadId' in fields
      ? base.safeExtend({ targetThreadId: fields.threadId as z.ZodType })
      : base
  ).strict();
  operationToolSchemas.set(key, schema);
  return schema;
}

export interface OperationToolBinding {
  /** Input that Core supplies. A Tool never shows it to the model, and refuses it from the model. */
  readonly bound: readonly string[];
  /** The value of each bound field for one call. Fields that the operation does not have are left out. */
  readonly values: (id: JsonOperationId, occurrence: number) => Readonly<Record<string, unknown>>;
  /** Has the model name the Thread that the operation is about. */
  readonly namesThread?: boolean;
  readonly invoke: (id: JsonOperationId, value: unknown, signal: AbortSignal) => Promise<unknown>;
}

/** Offers one published operation to a model. What it may do is decided when the operation runs. */
export function createOperationTool(
  id: JsonOperationId,
  { bound, values, namesThread = false, invoke }: OperationToolBinding
): AgentTool {
  const definition = OPERATION_DEFINITIONS[id];
  const fields = definition.inputSchema.shape;
  const schema = operationToolSchema(id, bound, namesThread);
  return {
    name: id,
    description: definition.description,
    input: schema,
    async execute(value, { signal, toolOccurrence }) {
      signal.throwIfAborted();
      const parsed = schema.safeParse(value);
      if (!parsed.success)
        return failed({
          code: 'invalid_tool_input',
          message: formatToolInputError(parsed.error),
        });
      const { targetThreadId, ...given } = parsed.data as Record<string, unknown>;
      const supplied = {
        ...values(id, toolOccurrence),
        ...(namesThread ? { threadId: targetThreadId } : {}),
      };
      try {
        return succeeded(
          await invoke(
            id,
            {
              ...given,
              ...Object.fromEntries(Object.entries(supplied).filter(([field]) => field in fields)),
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
}

/** A result that tells the model by its code why a call did nothing. */
export const failed = (value: { code: string; message?: string }): AgentToolResult => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

/** A result that is too large, or that holds something like a credential, is not shown. */
export function succeeded(value: unknown): AgentToolResult {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) > MAX_RESULT_BYTES || redactInternalAgentText(text) !== text
    ? failed({
        code: 'tool_result_unavailable',
        message: 'The operation ran, but its result cannot be shown here.',
      })
    : { isError: false, content: [{ type: 'text', text }] };
}
