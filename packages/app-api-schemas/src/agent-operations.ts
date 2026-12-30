import { RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { GetAgentCatalogEntryResponseSchema, ListAgentCatalogResponseSchema } from './agents.js';
import { AgentHealthRefreshResponseSchema } from './dashboard.js';
import type { OperationDefinition } from './operation-contract.js';

/** Public credentials retain current Workspace admission and administrator eligibility. */
const credentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

/** Agent declarations reuse native payloads and closed admission strategies. */
export const AGENT_OPERATION_DEFINITIONS = {
  'agent.start': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Start a retained, stopped Chat Agent.',
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        scopeKey: z.string().min(1).max(1024),
        expectedRevision: z.number().int().positive(),
        requestId: RequestIdSchema,
      })
      .strict(),
    outputSchema: z
      .object({
        scopeKey: z.string(),
        state: z.literal('Active'),
        revision: z.number().int().positive(),
      })
      .strict(),
    credentials,
    target: { kind: 'workspace' },
  },
  'agent.health-refresh': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Refresh the selected Workspace Agent health.',
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: AgentHealthRefreshResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'agent.list': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List product-visible Agents across authorized Workspaces.',
    inputSchema: z.object({}).strict(),
    outputSchema: ListAgentCatalogResponseSchema,
    credentials: [...credentials, 'coordinator'],
    target: { kind: 'authorized-workspaces' },
  },
  'agent.read': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one product-visible Agent across authorized Workspaces.',
    inputSchema: z.object({ agentId: z.string().min(1) }).strict(),
    outputSchema: GetAgentCatalogEntryResponseSchema,
    credentials,
    target: { kind: 'authorized-workspaces' },
  },
} as const satisfies Record<string, OperationDefinition>;
