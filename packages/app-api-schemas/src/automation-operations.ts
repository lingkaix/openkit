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
  target: { kind: 'automation' },
} as const;
/** Definition-derived public projection of durable Workspace schedules. */
export const AUTOMATION_OPERATION_DEFINITIONS = {
  'automation.list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List automation definitions in authorized Workspaces.',
    inputSchema: z.object({}).strict(),
    outputSchema: ListAutomationsResponseSchema,
    credentials,
    target: { kind: 'authorized-workspaces' },
  },
  'automation.history': {
    stability: 'release-coupled',
    ...child,
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read bounded occurrence history and exact expired ranges.',
    inputSchema: AutomationHistoryRequestSchema.strict(),
    outputSchema: AutomationHistoryResponseSchema,
  },
  'automation.create': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    description: 'Create one paused automation definition.',
    inputSchema: CreateAutomationRequestSchema.strict(),
    outputSchema: AutomationRecordSchema,
    credentials,
    target: { kind: 'workspace' },
    successStatus: 201,
  },
  'automation.update': {
    stability: 'release-coupled',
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
    returnsOneTimeSecret: false,
    ...child,
    description: 'Delete one automation definition.',
    inputSchema: z.object({ automationId: AutomationIdSchema }).strict(),
    outputSchema: z.null(),
    successStatus: 204,
  },
} as const satisfies Record<string, OperationDefinition>;
