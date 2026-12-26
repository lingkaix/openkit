import {
  type AuthChangePasswordRequest,
  AuthChangePasswordRequestSchema,
  type AuthChangePasswordResponse,
  AuthChangePasswordResponseSchema,
  type AuthEmailRequest,
  AuthEmailRequestSchema,
  type AuthGetSessionResponse,
  AuthGetSessionResultSchema,
  type AuthSignInEmailResponse,
  AuthSignInEmailResponseSchema,
  type AuthSignOutResponse,
  AuthSignOutResponseSchema,
  type AuthSignUpEmailRequest,
  AuthSignUpEmailRequestSchema,
  type AuthSignUpEmailResponse,
  AuthSignUpEmailResponseSchema,
  type CompleteRegistrationRequest,
  CompleteRegistrationRequestSchema,
  type CompleteRegistrationResponse,
  CompleteRegistrationResponseSchema,
} from '@openkit/app-api-schemas';
import type { ClientTransport } from './transport.js';

/** Email/password auth client. */
export interface EmailAuthClient {
  /** Redeems a registration invitation once. Sign-in remains a separate action. */
  completeRegistration(input: CompleteRegistrationRequest): Promise<CompleteRegistrationResponse>;
  /** Creates a Better Auth email/password user and session. */
  signUp(input: AuthSignUpEmailRequest): Promise<AuthSignUpEmailResponse>;
  /** Creates a Better Auth email/password session. */
  signIn(input: AuthEmailRequest): Promise<AuthSignInEmailResponse>;
  /** Changes the signed-in user's password; with revokeOtherSessions ends other sessions and rotates this one. */
  changePassword(input: AuthChangePasswordRequest): Promise<AuthChangePasswordResponse>;
  /** Clears the active Better Auth session. */
  signOut(): Promise<AuthSignOutResponse>;
  /** Reads the active Better Auth session, or null when the browser has none. */
  getSession(): Promise<AuthGetSessionResponse | null>;
}

/** Creates the email/password auth client. */
export function createEmailAuthClient(transport: ClientTransport): EmailAuthClient {
  return {
    completeRegistration: (input) =>
      transport.postJson(
        '/api/auth/registration/complete',
        CompleteRegistrationRequestSchema.parse(input),
        CompleteRegistrationResponseSchema
      ),
    signUp: (input) =>
      transport.postJson(
        '/api/auth/sign-up/email',
        AuthSignUpEmailRequestSchema.parse(input),
        AuthSignUpEmailResponseSchema
      ),
    signIn: (input) =>
      transport.postJson(
        '/api/auth/sign-in/email',
        AuthEmailRequestSchema.parse(input),
        AuthSignInEmailResponseSchema
      ),
    changePassword: async (input) =>
      transport.postJson(
        '/api/auth/change-password',
        AuthChangePasswordRequestSchema.parse(input),
        AuthChangePasswordResponseSchema
      ),
    signOut: () => transport.postJson('/api/auth/sign-out', {}, AuthSignOutResponseSchema),
    getSession: () => transport.getJson('/api/auth/get-session', AuthGetSessionResultSchema),
  };
}
