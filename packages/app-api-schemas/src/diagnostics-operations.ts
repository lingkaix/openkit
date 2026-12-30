import { z } from 'zod';
import {
  AppDiagnosticsResponseSchema,
  SecurityPostureResponseSchema,
  SetupDiagnosticsResponseSchema,
} from './diagnostics.js';
import type { OperationDefinition } from './operation-contract.js';

/** Product diagnostics retain current administrator admission; support probes stay outside this table. */
export const DIAGNOSTICS_OPERATION_DEFINITIONS = {
  'diagnostics.app': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read application runtime diagnostics.',
    inputSchema: z.object({}).strict(),
    outputSchema: AppDiagnosticsResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'server' },
  },
  'diagnostics.setup': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read setup diagnostics.',
    inputSchema: z.object({}).strict(),
    outputSchema: SetupDiagnosticsResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'server' },
  },
  'diagnostics.security-posture': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read the server security configuration posture report.',
    inputSchema: z.object({}).strict(),
    outputSchema: SecurityPostureResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'server' },
  },
} as const satisfies Record<string, OperationDefinition>;
