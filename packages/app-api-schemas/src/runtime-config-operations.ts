import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';
import {
  AgentNativeEnvironmentResponseSchema,
  RuntimeConfigSchemaCatalogResponseSchema,
  UpdateAgentNativeEnvironmentRequestSchema,
} from './runtime-config.js';

/** Deployment administrator configuration commands retain their native revision and image checks. */
export const RUNTIME_CONFIG_OPERATION_DEFINITIONS = {
  'runtime.agent-environment-read': {
    stability: 'release-coupled',
    description:
      'Read admitted Agent environment defaults, overrides and native application status.',
    inputSchema: z.object({ agentId: z.string().min(1) }).strict(),
    outputSchema: AgentNativeEnvironmentResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: false,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'runtime.agent-environment-update': {
    stability: 'release-coupled',
    description: 'Edit Agent environment overrides against exact revision and image evidence.',
    inputSchema: UpdateAgentNativeEnvironmentRequestSchema,
    outputSchema: AgentNativeEnvironmentResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: true,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'runtime.schemas': {
    stability: 'release-coupled',
    description: 'Read runtime configuration schemas.',
    inputSchema: z.object({}).strict(),
    outputSchema: RuntimeConfigSchemaCatalogResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: false,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
} as const satisfies Record<string, OperationDefinition>;
