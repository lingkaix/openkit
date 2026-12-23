import { createHash } from 'node:crypto';
import type {
  GetWorkerEnvironmentStatusResponse,
  ListWorkerEnvironmentsQuery,
  ListWorkerEnvironmentsResponse,
} from '@openkit/app-api-schemas';
import {
  operationModelInput,
  type PrepareWorkerEnvironmentRequest,
  WORKER_ENVIRONMENT_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { entityIdPattern } from '@openkit/protocol';
import { z } from 'zod';

import type { Actor } from '../auth/identity.js';
import type { AgentTool, AgentToolResult } from '../internal-agents/internal-agent-loop.js';
import type { AdministrationEnvironmentTools } from './administration-tools.js';

/** Existing read operations needed by the administration environment Tool adapter. */
export interface AdministrationEnvironmentReadOperations {
  list(
    context: { readonly actor: Actor; readonly workspaceId: string },
    input: ListWorkerEnvironmentsQuery
  ): Promise<ListWorkerEnvironmentsResponse>;
  status(
    context: { readonly actor: Actor; readonly workspaceId: string },
    input: { readonly storageRef: string }
  ): Promise<GetWorkerEnvironmentStatusResponse>;
}

/** Dependencies for the fixed Worker environment Tool adapter. */
export interface CreateAdministrationEnvironmentToolsInput {
  readonly actor: Actor;
  readonly operations: AdministrationEnvironmentReadOperations;
  readonly candidateTools: readonly [AgentTool, AgentTool];
}

const LIST_INPUT = z.strictObject({
  workspaceId: z.string().min(1),
  after: z.string().regex(entityIdPattern('wst')).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const STATUS_INPUT = z.strictObject({
  workspaceId: z.string().min(1),
  storageRef: z.string().regex(entityIdPattern('wst')),
});

/** Creates the exact list, status, and owner-supplied preparation and recovery Tool sequence. */
export function createAdministrationEnvironmentTools(
  input: CreateAdministrationEnvironmentToolsInput
): AdministrationEnvironmentTools {
  if (
    input.candidateTools[0].name !== 'worker-environment.prepare' ||
    input.candidateTools[1].name !== 'worker-environment.recover'
  ) {
    throw new Error('Administration prepare Tool identity is invalid.');
  }
  return [
    {
      name: 'worker-environment.list',
      description:
        'List a bounded page of retained Worker environments currently visible to the administrator in one exact Workspace.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workspaceId: { type: 'string', minLength: 1 },
          after: { type: 'string', pattern: entityIdPattern('wst').source },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['workspaceId'],
      },
      input: LIST_INPUT,
      execute: async (value) =>
        operationResult(() => {
          const args = value as { workspaceId: string; after?: string; limit?: number };
          return input.operations.list(
            { actor: input.actor, workspaceId: args.workspaceId },
            { ...(args.after ? { after: args.after } : {}), limit: args.limit ?? 50 }
          );
        }),
    },
    {
      name: 'worker-environment.status',
      description:
        'Inspect current Core and host status for one exact retained Worker environment in one exact Workspace.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workspaceId: { type: 'string', minLength: 1 },
          storageRef: { type: 'string', pattern: entityIdPattern('wst').source },
        },
        required: ['workspaceId', 'storageRef'],
      },
      input: STATUS_INPUT,
      execute: async (value) =>
        operationResult(() => {
          const args = value as { workspaceId: string; storageRef: string };
          return input.operations.status(
            { actor: input.actor, workspaceId: args.workspaceId },
            { storageRef: args.storageRef }
          );
        }),
    },
    ...input.candidateTools,
  ];
}

// The model input of prepare and recover is the published operation minus the bound Turn fields.
const PREPARE_MODEL_SCHEMA = operationModelInput(
  WORKER_ENVIRONMENT_OPERATION_DEFINITIONS['worker-environment.prepare'].inputSchema,
  ['administrationThreadId', 'requestId']
);
const RECOVER_MODEL_SCHEMA = operationModelInput(
  WORKER_ENVIRONMENT_OPERATION_DEFINITIONS['worker-environment.recover'].inputSchema,
  ['administrationThreadId', 'requestId']
);
const PREPARE_INPUT_SCHEMA = z.toJSONSchema(PREPARE_MODEL_SCHEMA);
const RECOVER_INPUT_SCHEMA = z.toJSONSchema(RECOVER_MODEL_SCHEMA);

/** Creates preparation and recovery Tools bound to its actual private Turn, with no model-selected authority. */
export function createAdministrationEnvironmentCandidateTools(input: {
  readonly actor: Actor;
  readonly administrationThreadId: string;
  readonly administrationTurnId: string;
  readonly prepare: (
    context: { actor: Actor; administrationTurnId: string },
    request: PrepareWorkerEnvironmentRequest
  ) => Promise<unknown>;
}): readonly [AgentTool, AgentTool] {
  function candidateTool(mode: 'prepare' | 'recover'): AgentTool {
    const definition = WORKER_ENVIRONMENT_OPERATION_DEFINITIONS[`worker-environment.${mode}`];
    const schema = mode === 'prepare' ? PREPARE_MODEL_SCHEMA : RECOVER_MODEL_SCHEMA;
    return {
      name: `worker-environment.${mode}`,
      description: definition.description,
      inputSchema: mode === 'prepare' ? PREPARE_INPUT_SCHEMA : RECOVER_INPUT_SCHEMA,
      input: schema,
      execute: async (value, context) =>
        operationResult(async () => {
          const parsed = schema.safeParse(value);
          if (!parsed.success)
            throw Object.assign(new Error('Invalid preparation input.'), {
              code: 'invalid_request',
            });
          const digest = createHash('sha256')
            .update(
              JSON.stringify([input.actor.userId, input.administrationTurnId, context.callId])
            )
            .digest('hex');
          const requestId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
          return input.prepare(
            { actor: input.actor, administrationTurnId: input.administrationTurnId },
            {
              ...parsed.data,
              mode,
              administrationThreadId: input.administrationThreadId,
              requestId,
            } as PrepareWorkerEnvironmentRequest
          );
        }),
    };
  }
  return [candidateTool('prepare'), candidateTool('recover')];
}

async function operationResult(
  operation: () => unknown | Promise<unknown>
): Promise<AgentToolResult> {
  try {
    const result = await operation();
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    const record = asRecord(error);
    const failure = safeOperationFailure(record?.code);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            code: failure.code,
            message: failure.message,
          }),
        },
      ],
      isError: true,
    };
  }
}

function safeOperationFailure(code: unknown): { readonly code: string; readonly message: string } {
  if (code === 'not_granted')
    return { code, message: 'The current execution grant does not permit this operation.' };
  if (
    code === 'recovery_required' ||
    code === 'thread_busy' ||
    code === 'revision_conflict' ||
    code === 'candidate_conflict'
  ) {
    return {
      code,
      message: 'Preparation requires current candidate and execution-state inspection.',
    };
  }
  if (code === 'invalid_request') {
    return { code, message: 'The Worker environment request is invalid.' };
  }
  if (code === 'not_found') {
    return { code, message: 'The Worker environment is unavailable.' };
  }
  if (code === 'unavailable') {
    return { code, message: 'The Worker environment dependency is unavailable.' };
  }
  if (code === 'worker_release_incompatible') {
    return {
      code,
      message:
        'Worker build identity is absent, invalid or different from the running Core release.',
    };
  }
  if (code === 'workspace_access_denied') {
    return { code, message: 'Workspace access denied.' };
  }
  return {
    code: 'worker_environment_failed',
    message: 'The Worker environment operation failed.',
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
