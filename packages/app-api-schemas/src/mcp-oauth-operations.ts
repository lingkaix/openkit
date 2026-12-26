import { AccessTokenIdSchema, UserIdSchema } from '@openkit/protocol';
import { CreateOpenKitAccessTokenRequestSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

const browserDecision = {
  stability: 'release-coupled',
  credentials: ['local-user', 'user-session'],
  scope: { kind: 'user' },
  target: { kind: 'user' },
  policyOperation: 'api.call',
  binding: 'json',
  inputSensitivity: 'secret stdin',
  returnsOneTimeSecret: true,
  successStatus: 200,
} as const;
const binding = CreateOpenKitAccessTokenRequestSchema.shape.workspaceIds.unwrap();
const preview = { consentToken: z.string().min(1).max(32768), resource: z.string().url() };

/** The signed-in person previews the exact request before making a decision. */
export const MCP_OAUTH_OPERATION_DEFINITIONS = {
  'mcp.oauth-preview': {
    ...browserDecision,
    description:
      'Check a desktop client’s request and show the Workspaces available to this person.',
    mutating: false,
    inputSchema: z.strictObject({ query: z.string().min(1).max(16384) }),
    outputSchema: z.strictObject({
      ...preview,
      userId: UserIdSchema,
      clientName: z.string(),
      redirectUri: z.string(),
      workspaces: z.array(z.strictObject({ id: binding.element, name: z.string() })),
      expiresAt: CreateOpenKitAccessTokenRequestSchema.shape.expiresAt,
      canWrite: z.boolean(),
    }),
  },
  'mcp.oauth-approve': {
    ...browserDecision,
    description: 'Allow or deny a desktop client’s request for access to selected Workspaces.',
    mutating: true,
    inputSchema: z.strictObject({
      ...preview,
      choice: z.discriminatedUnion('decision', [
        z.strictObject({ decision: z.literal('deny') }),
        z.strictObject({
          decision: z.literal('approve'),
          workspaceIds: binding.min(1),
          access: z.enum(['read', 'write']),
          expiresAt: CreateOpenKitAccessTokenRequestSchema.shape.expiresAt,
        }),
      ]),
    }),
    outputSchema: z.union([
      z.strictObject({ redirectTo: z.string() }),
      z.strictObject({
        redirectTo: z.string(),
        tokenId: AccessTokenIdSchema,
        expiresAt: CreateOpenKitAccessTokenRequestSchema.shape.expiresAt,
      }),
    ]),
  },
} as const satisfies Record<string, OperationDefinition>;
