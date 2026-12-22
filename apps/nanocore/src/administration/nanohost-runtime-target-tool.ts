import { ADMINISTRATION_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import type { AgentTool, AgentToolResult } from '../internal-agents/internal-agent-loop.js';
import { OperationError } from '../operation-error.js';
import type { EntryPort } from '../operation-invocation.js';

/** Trusted dependencies for the configured RuntimeTarget read. */
export interface CreateAdministrationNanoHostRuntimeTargetToolInput {
  readonly invoke: EntryPort;
  /** Authenticated administrator; never supplied by the model. */
  readonly actor: Actor;
  /** Actual private administration Turn supplied by entry assembly. */
  readonly lineage: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
  };
}

/** Derives the fixed administration read Tool and routes each call through native invocation. */
export function createAdministrationNanoHostRuntimeTargetTool(
  input: CreateAdministrationNanoHostRuntimeTargetToolInput
): AgentTool {
  const id = 'nanohost.runtime-target';
  const definition = ADMINISTRATION_OPERATION_DEFINITIONS[id];
  return {
    name: id,
    description: definition.description,
    inputSchema: z.toJSONSchema(definition.inputSchema),
    execute: async (value): Promise<AgentToolResult> => {
      try {
        const output = await input.invoke(id, value as never, {
          kind: 'public',
          actor: input.actor,
          delivery: 'model',
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(output) }],
          details: {
            operationId: id,
            actor: { kind: 'user', id: input.actor.userId },
            ...input.lineage,
          },
        };
      } catch (error) {
        if (!(error instanceof OperationError)) throw error;
        const code =
          error.code === 'invalid_request' || error.code === 'bound_input_conflict'
            ? 'nanohost_runtime_target_scope_rejected'
            : error.code;
        return {
          content: [{ type: 'text', text: JSON.stringify({ code, message: error.message }) }],
          isError: true,
        };
      }
    },
  };
}
