import { ReadCallerRequestSchema, ReadCallerResponseSchema } from './caller.js';
import { defineApiOperations } from './operation-contract.js';

/** Current-caller read reuses canonical-user admission and current Workspace source audiences. */
export const CALLER_OPERATION_DEFINITIONS = defineApiOperations({
  'caller.read': {
    stability: 'settled',
    description: 'Read current caller identity and optional owned Workspace retained-work counts.',
    inputSchema: ReadCallerRequestSchema,
    outputSchema: ReadCallerResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'user' },
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
});
