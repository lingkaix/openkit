import { NanoHostTransportTokenIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import {
  AbortNanoHostTransportRotationResponseSchema,
  DecommissionNanoHostRequestSchema,
  DecommissionNanoHostResponseSchema,
  EnrollNanoHostRequestSchema,
  EnrollNanoHostResponseSchema,
  IssueNanoHostTransportTokenRequestSchema,
  IssueNanoHostTransportTokenResponseSchema,
  NanoHostRuntimeTargetStatusResponseSchema,
  RotateNanoHostTransportTokenRequestSchema,
  RotateNanoHostTransportTokenResponseSchema,
} from './nanohost.js';
import type { OperationDefinition } from './operation-contract.js';

/** Release-authored nanohost contracts; execution and current administrator authority stay in NanoCore. */
export const NANOHOST_OPERATION_DEFINITIONS = {
  'nanohost.enroll': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    description:
      'Enroll the named configured NanoHost (`nanohost.identityId` in the server configuration) through an exclusive named-slot credential write.',
    inputSchema: EnrollNanoHostRequestSchema.strict(),
    outputSchema: EnrollNanoHostResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'deployment' },
    successStatus: 201,
  },
  'nanohost.runtime-target': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      "Read the configured NanoHost execution-host RuntimeTarget readiness. NanoHost is not an LLM Provider. Input must be an empty object; this Tool cannot select a host, deployment, or scope. The result is Core's stored projection at observedAt, not a live host probe.",
    inputSchema: z.object({}).strict(),
    outputSchema: NanoHostRuntimeTargetStatusResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'configured-runtime-target' },
  },
  'nanohost.token-issue': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    description:
      'Issue a NanoHost transport Token for the named enrolled NanoHost through a proved configured-slot write.',
    inputSchema: IssueNanoHostTransportTokenRequestSchema.strict(),
    outputSchema: IssueNanoHostTransportTokenResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'deployment' },
    successStatus: 201,
  },
  'nanohost.token-rotate': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Rotate a NanoHost transport Token into the opposite configured slot.',
    inputSchema: RotateNanoHostTransportTokenRequestSchema.extend({
      tokenId: NanoHostTransportTokenIdSchema,
    }).strict(),
    outputSchema: RotateNanoHostTransportTokenResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'deployment' },
  },
  'nanohost.token-rotation-abort': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Abort a NanoHost transport Token rotation and clear the successor slot.',
    inputSchema: z.object({ tokenId: NanoHostTransportTokenIdSchema }).strict(),
    outputSchema: AbortNanoHostTransportRotationResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'deployment' },
  },
  'nanohost.decommission': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Decommission the named configured NanoHost identity and clear both credential slots. Repeating the same request finishes incomplete cleanup.',
    inputSchema: DecommissionNanoHostRequestSchema.strict(),
    outputSchema: DecommissionNanoHostResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'deployment' },
  },
} as const satisfies Record<string, OperationDefinition>;
