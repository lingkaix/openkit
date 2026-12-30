import { z } from 'zod';
import {
  ListInboundCredentialsResponseSchema,
  RevokeInboundCredentialRequestSchema,
  RevokeInboundCredentialResponseSchema,
} from './inbound-credentials.js';
import { defineApiOperations } from './operation-contract.js';

/** One material-free management surface over the original inbound credential owners. */
export const INBOUND_CREDENTIAL_OPERATION_DEFINITIONS = defineApiOperations({
  'credential.list': {
    stability: 'release-coupled',
    description:
      'List owned inbound credentials, keys of external programs that the caller manages, and administrator-visible transport credentials.',
    inputSchema: z.object({}).strict(),
    outputSchema: ListInboundCredentialsResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'user' },
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'credential.revoke': {
    stability: 'release-coupled',
    description:
      'Revoke an owned inbound credential, end the key of an external program, or end an original Worker run.',
    inputSchema: RevokeInboundCredentialRequestSchema,
    outputSchema: RevokeInboundCredentialResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'user' },
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
});
