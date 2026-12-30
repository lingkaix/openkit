import { ThreadIdSchema, TurnIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { RetryInterruptedWorkerCheckpointResponseSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  ListInterruptedWorkerStatesResponseSchema,
  RetryInterruptedWorkerCheckpointRequestSchema,
} from './dashboard.js';
import type { OperationDefinition } from './operation-contract.js';

const credentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;
/** Recovery projection retains the original attempt and exact request identity. */
export const RECOVERY_OPERATION_DEFINITIONS = {
  'recovery.worker-list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List interrupted worker states in authorized Workspaces.',
    credentials,
    target: { kind: 'authorized-workspaces' },
    inputSchema: z.object({}).strict(),
    outputSchema: ListInterruptedWorkerStatesResponseSchema,
  },
  'recovery.checkpoint-retry': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Release one interrupted worker attempt for a later fresh start.',
    credentials,
    target: {
      kind: 'addressed-turn',
      lineage: 'recovery-checkpoint',
      threadField: 'threadId',
      turnField: 'turnId',
    },
    inputSchema: RetryInterruptedWorkerCheckpointRequestSchema.extend({
      workspaceId: WorkspaceIdSchema,
      threadId: ThreadIdSchema,
      turnId: TurnIdSchema,
    }),
    outputSchema: RetryInterruptedWorkerCheckpointResponseSchema,
  },
} as const satisfies Record<string, OperationDefinition>;
