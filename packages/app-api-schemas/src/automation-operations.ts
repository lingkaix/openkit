import { AutomationIdSchema } from '@openkit/protocol';
import {
  CreateAutomationRequestSchema,
  UpdateAutomationRequestSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  AutomationHistoryRequestSchema,
  AutomationHistoryResponseSchema,
  AutomationRecordSchema,
  ListAutomationsResponseSchema,
} from './automation.js';
import type { OperationDefinition } from './operation-contract.js';

const credentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;
const child = {
  credentials,
  scope: { kind: 'opaque-child-workspace', childOwner: 'automation', childField: 'automationId' },
  target: { kind: 'automation' },
  policyOperation: 'workspace.configure',
  mutating: true,
} as const;
/** Definition-derived public projection of durable Workspace schedules. */
export const AUTOMATION_OPERATION_DEFINITIONS = {
  'automation.list': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List automation definitions in authorized Workspaces.',
    inputSchema: z.object({}).strict(),
    outputSchema: ListAutomationsResponseSchema,
    credentials,
    scope: { kind: 'authorized-workspace-set' },
    target: { kind: 'authorized-workspaces' },
    policyOperation: 'workspace.read',
    mutating: false,
  },
  'automation.history': {
    stability: 'release-coupled',
    ...child,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read bounded occurrence history and exact expired ranges.',
    inputSchema: AutomationHistoryRequestSchema.strict(),
    outputSchema: AutomationHistoryResponseSchema,
    policyOperation: 'workspace.read',
    mutating: false,
  },
  'automation.create': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    description: 'Create one paused automation definition.',
    inputSchema: CreateAutomationRequestSchema.strict(),
    outputSchema: AutomationRecordSchema,
    credentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.configure',
    mutating: true,
    successStatus: 201,
  },
  'automation.update': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...child,
    description: 'Update one automation definition.',
    inputSchema: UpdateAutomationRequestSchema.safeExtend({
      automationId: AutomationIdSchema,
    }).strict(),
    outputSchema: AutomationRecordSchema,
  },
  'automation.delete': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    ...child,
    description: 'Delete one automation definition.',
    inputSchema: z.object({ automationId: AutomationIdSchema }).strict(),
    outputSchema: z.null(),
    successStatus: 204,
  },
} as const satisfies Record<string, OperationDefinition>;
