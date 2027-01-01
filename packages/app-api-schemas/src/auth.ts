import { AccessTokenIdSchema, UserIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import {
  HumanCreationPasswordInputLimitSchema,
  HumanDisplayNameInputLimitSchema,
  HumanEmailInputLimitSchema,
  OpenKitAccessTokenScopeSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { addRawSecretIssues } from './raw-secrets.js';

/** OpenKit access-token lifecycle status. */
export const OpenKitAccessTokenStatusSchema = z.enum(['active', 'expired', 'revoked', 'rotated']);

/** Redacted OpenKit access-token read model. */
export const OpenKitAccessTokenRecordSchema = z
  .object({
    tokenId: AccessTokenIdSchema,
    ownerUserId: UserIdSchema,
    scope: OpenKitAccessTokenScopeSchema,
    workspaceIds: z.array(WorkspaceIdSchema),
    status: OpenKitAccessTokenStatusSchema,
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    revokedAt: z.string().datetime().nullable(),
    predecessorTokenId: AccessTokenIdSchema.nullable(),
    rotatedGraceExpiresAt: z.string().datetime().nullable(),
    lastUsedAt: z.string().datetime().nullable(),
    lastUsedEntry: z.string().min(1).nullable(),
    lastUsedSource: z.string().min(1).nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** OpenKit access-token issue response with the one-time plaintext token. */
export const CreateOpenKitAccessTokenResponseSchema = z
  .object({
    token: z.string().regex(/^okt_[A-Za-z0-9_-]+$/),
    record: OpenKitAccessTokenRecordSchema,
  })
  .strict();

/** OpenKit access-token rotation request. */
export const RotateOpenKitAccessTokenRequestSchema = z
  .object({
    graceSeconds: z.number().int().min(0).default(86_400),
  })
  .strict();

/** OpenKit access-token rotation response with the one-time plaintext token. */
export const RotateOpenKitAccessTokenResponseSchema = z
  .object({
    token: z.string().regex(/^okt_[A-Za-z0-9_-]+$/),
    record: OpenKitAccessTokenRecordSchema,
    rotatedRecord: OpenKitAccessTokenRecordSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value.record, ctx, ['record']);
    addRawSecretIssues(value.rotatedRecord, ctx, ['rotatedRecord']);
  });

/** Signed-in user's redacted server-admin tokens plus the effective default. */
export const ListMyAdminAccessTokensResponseSchema = z
  .object({
    items: z.array(OpenKitAccessTokenRecordSchema),
    defaultTokenId: AccessTokenIdSchema.nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Request to select one owned usable server-admin token as the effective default. */
export const SetMyAdminAccessTokenDefaultRequestSchema = z
  .object({
    tokenId: AccessTokenIdSchema,
  })
  .strict();

/** Response after selecting the signed-in user's effective default server-admin token. */
export const SetMyAdminAccessTokenDefaultResponseSchema = ListMyAdminAccessTokensResponseSchema;

/** OpenKit server bootstrap token consumption response. */
export const ConsumeOpenKitBootstrapTokenResponseSchema = CreateOpenKitAccessTokenResponseSchema;

/** Email/password auth request body. */
export const AuthEmailRequestSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

/** Email/password sign-up request body. */
export const AuthSignUpEmailRequestSchema = AuthEmailRequestSchema.extend({
  email: HumanEmailInputLimitSchema.email(),
  name: HumanDisplayNameInputLimitSchema.min(1),
  password: HumanCreationPasswordInputLimitSchema.min(1),
});

/** Only the person setting up the account supplies a name and password. */
export const RegistrationCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const CompleteRegistrationRequestSchema = z.strictObject({
  code: RegistrationCodeSchema,
  name: HumanDisplayNameInputLimitSchema.trim().min(1),
  password: HumanCreationPasswordInputLimitSchema.min(8),
});
export type CompleteRegistrationRequest = z.infer<typeof CompleteRegistrationRequestSchema>;
export const CompleteRegistrationResponseSchema = z.strictObject({ success: z.literal(true) });
export type CompleteRegistrationResponse = z.infer<typeof CompleteRegistrationResponseSchema>;

/** Body of the unsigned registration lookup. The code is never a URL field. */
export const RegistrationLookupRequestSchema = z.strictObject({
  code: RegistrationCodeSchema,
});
export type RegistrationLookupRequest = z.infer<typeof RegistrationLookupRequestSchema>;

/** The invited email and the expiry already stored on that invitation. */
export const RegistrationLookupResponseSchema = z.strictObject({
  email: z.string().email(),
  expiresAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
});
export type RegistrationLookupResponse = z.infer<typeof RegistrationLookupResponseSchema>;

/** Unsigned answer for whether open sign-up is enabled. Nothing else. */
export const RegistrationOpenResponseSchema = z.strictObject({
  open: z.boolean(),
});
export type RegistrationOpenResponse = z.infer<typeof RegistrationOpenResponseSchema>;

/** Name-only profile update. Email is not an input. */
export const UpdateDisplayNameRequestSchema = z.strictObject({
  name: HumanDisplayNameInputLimitSchema.trim().min(1),
});
export type UpdateDisplayNameRequest = z.infer<typeof UpdateDisplayNameRequestSchema>;
export const UpdateDisplayNameResponseSchema = z.strictObject({
  status: z.literal(true),
});
export type UpdateDisplayNameResponse = z.infer<typeof UpdateDisplayNameResponseSchema>;

/** Better Auth user payload returned to the browser. */
export const AuthUserSchema = z
  .object({
    id: UserIdSchema,
    email: z.string().email(),
    name: z.string().min(1),
    image: z.string().nullable().optional(),
    emailVerified: z.boolean(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .passthrough();

/** Browser auth response for email sign-up. */
export const AuthSignUpEmailResponseSchema = z
  .object({
    token: z.string().min(1).nullable(),
    user: AuthUserSchema,
  })
  .strict();

/** Browser auth response for email sign-in. */
export const AuthSignInEmailResponseSchema = z
  .object({
    redirect: z.boolean(),
    token: z.string().min(1),
    url: z.string().min(1).nullable().optional(),
    user: AuthUserSchema,
  })
  .strict();

/** Signed-in user password change request using the same new-password limits as registration. */
export const AuthChangePasswordRequestSchema = z
  .object({
    currentPassword: z.string().min(1),
    newPassword: HumanCreationPasswordInputLimitSchema.min(8),
    revokeOtherSessions: z.boolean().optional(),
  })
  .strict();

/** Signed-in user password change response returned by Better Auth. */
export const AuthChangePasswordResponseSchema = z
  .object({
    token: z.string().min(1).nullable(),
    user: AuthUserSchema,
  })
  .strict();

/** Browser auth response for sign-out. */
export const AuthSignOutResponseSchema = z
  .object({
    success: z.literal(true),
  })
  .strict();

/**
 * Signed-in Better Auth session read.
 *
 * The route returns this object for an active session and JSON null when no session is present. Extra session fields stay ignored.
 */
export const AuthGetSessionResponseSchema = z
  .object({
    user: AuthUserSchema,
  })
  .passthrough();

/** Active session body, or null when the browser has no session. */
export const AuthGetSessionResultSchema = z.union([AuthGetSessionResponseSchema, z.null()]);

/** Email/password auth request body. */
export type AuthEmailRequest = z.infer<typeof AuthEmailRequestSchema>;
/** Email/password sign-up request body. */
export type AuthSignUpEmailRequest = z.infer<typeof AuthSignUpEmailRequestSchema>;
/** Signed-in user password change request body. */
export type AuthChangePasswordRequest = z.infer<typeof AuthChangePasswordRequestSchema>;
/** Signed-in user password change response. */
export type AuthChangePasswordResponse = z.infer<typeof AuthChangePasswordResponseSchema>;
/** OpenKit access-token lifecycle status. */
export type OpenKitAccessTokenStatus = z.infer<typeof OpenKitAccessTokenStatusSchema>;
/** Redacted OpenKit access-token read model. */
export type OpenKitAccessTokenRecord = z.infer<typeof OpenKitAccessTokenRecordSchema>;
/** OpenKit access-token issue response. */
export type CreateOpenKitAccessTokenResponse = z.infer<
  typeof CreateOpenKitAccessTokenResponseSchema
>;
/** OpenKit access-token rotation request. */
export type RotateOpenKitAccessTokenRequest = z.infer<typeof RotateOpenKitAccessTokenRequestSchema>;
/** OpenKit access-token rotation response. */
export type RotateOpenKitAccessTokenResponse = z.infer<
  typeof RotateOpenKitAccessTokenResponseSchema
>;
/** Signed-in user's redacted server-admin token list. */
export type ListMyAdminAccessTokensResponse = z.infer<typeof ListMyAdminAccessTokensResponseSchema>;
/** Request to select the signed-in user's default server-admin token. */
export type SetMyAdminAccessTokenDefaultRequest = z.infer<
  typeof SetMyAdminAccessTokenDefaultRequestSchema
>;
/** Response after selecting the signed-in user's default server-admin token. */
export type SetMyAdminAccessTokenDefaultResponse = z.infer<
  typeof SetMyAdminAccessTokenDefaultResponseSchema
>;
/** OpenKit server bootstrap token consumption response. */
export type ConsumeOpenKitBootstrapTokenResponse = z.infer<
  typeof ConsumeOpenKitBootstrapTokenResponseSchema
>;
/** Browser auth response for email sign-up. */
export type AuthSignUpEmailResponse = z.infer<typeof AuthSignUpEmailResponseSchema>;
/** Browser auth response for email sign-in. */
export type AuthSignInEmailResponse = z.infer<typeof AuthSignInEmailResponseSchema>;
/** Browser auth response for sign-out. */
export type AuthSignOutResponse = z.infer<typeof AuthSignOutResponseSchema>;
/** Signed-in Better Auth session read. */
export type AuthGetSessionResponse = z.infer<typeof AuthGetSessionResponseSchema>;
