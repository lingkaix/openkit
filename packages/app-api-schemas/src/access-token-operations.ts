import { AccessTokenIdSchema } from '@openkit/protocol';
import {
  ConsumeOpenKitBootstrapTokenRequestSchema,
  CreateOpenKitAccessTokenRequestSchema,
  HumanEmailInputLimitSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  ConsumeOpenKitBootstrapTokenResponseSchema,
  CreateOpenKitAccessTokenResponseSchema,
  ListMyAdminAccessTokensResponseSchema,
  RegistrationCodeSchema,
  RotateOpenKitAccessTokenRequestSchema,
  RotateOpenKitAccessTokenResponseSchema,
  SetMyAdminAccessTokenDefaultRequestSchema,
  SetMyAdminAccessTokenDefaultResponseSchema,
} from './auth.js';
import type { OperationDefinition } from './operation-contract.js';

/** Human credential lifecycle declarations; bootstrap selects its separate actorless procedure. */
export const ACCESS_TOKEN_OPERATION_DEFINITIONS = {
  'token.my-admin-list': {
    stability: 'release-coupled',
    description: 'List owned redacted administrator tokens and the effective default.',
    inputSchema: z.object({}).strict(),
    outputSchema: ListMyAdminAccessTokensResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'user' },
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'token.my-admin-default': {
    stability: 'release-coupled',
    description: 'Select an owned usable administrator token as the effective default.',
    inputSchema: SetMyAdminAccessTokenDefaultRequestSchema,
    outputSchema: SetMyAdminAccessTokenDefaultResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'user' },
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'user.registration-invite': {
    stability: 'release-coupled',
    description:
      'Invite one new account to finish registration without a password from the issuer.',
    inputSchema: z.strictObject({
      email: HumanEmailInputLimitSchema.email(),
      expiresAt: z.string().datetime(),
    }),
    inputSensitivity: 'secret stdin',
    outputSchema: z.strictObject({ code: RegistrationCodeSchema }),
    credentials: ['user-session', 'deployment-administrator'],
    target: { kind: 'server' },
    returnsOneTimeSecret: true,
    successStatus: 201,
  },
  'token.create': {
    stability: 'settled',
    description: 'Create an OpenKit access token for one-time secret delivery.',
    inputSchema: CreateOpenKitAccessTokenRequestSchema,
    outputSchema: CreateOpenKitAccessTokenResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'server' },
    returnsOneTimeSecret: true,
    successStatus: 201,
  },
  'token.set-delegation': {
    stability: 'release-coupled',
    description:
      'Grant or revoke operations delegation on an existing administrator credential as its server owner.',
    inputSchema: z.strictObject({ tokenId: AccessTokenIdSchema, enabled: z.boolean() }),
    outputSchema: z.strictObject({ tokenId: AccessTokenIdSchema, enabled: z.boolean() }),
    credentials: ['user-session', 'deployment-administrator'],
    target: { kind: 'server' },
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'token.rotate': {
    stability: 'settled',
    description: 'Rotate an OpenKit access token for one-time secret delivery.',
    inputSchema: RotateOpenKitAccessTokenRequestSchema.safeExtend({ tokenId: AccessTokenIdSchema }),
    outputSchema: RotateOpenKitAccessTokenResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'server' },
    returnsOneTimeSecret: true,
    successStatus: 200,
  },
  'bootstrap.consume': {
    stability: 'settled',
    description:
      'Consume the bootstrap secret to create the login-capable owner and first administrator token.',
    inputSchema: ConsumeOpenKitBootstrapTokenRequestSchema,
    outputSchema: ConsumeOpenKitBootstrapTokenResponseSchema,
    credentials: ['bootstrap-secret'],
    target: { kind: 'server' },
    returnsOneTimeSecret: true,
    successStatus: 201,
    inputSensitivity: 'secret stdin',
  },
} as const satisfies Record<string, OperationDefinition>;
