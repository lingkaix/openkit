import { AsyncLocalStorage } from 'node:async_hooks';
import {
  CompleteRegistrationRequestSchema,
  RegistrationLookupRequestSchema,
} from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import {
  HumanCreationPasswordInputLimitSchema,
  HumanDisplayNameInputLimitSchema,
  HumanEmailInputLimitSchema,
} from '@openkit/protocol/retained';
import { betterAuth } from 'better-auth';
import { APIError, createAuthEndpoint, createAuthMiddleware } from 'better-auth/api';

import type { CoreMode } from '../config/mode.js';
import { type OpenKitConfig, resolveBindHost, resolveBindPort } from '../config/openkit-config.js';
import type { CoreDb } from '../storage/db.js';
import {
  commitBetterAuthStage,
  nativeBetterAuthAdapter,
  registrationDigest,
} from './better-auth-adapter.js';
import {
  isCanonicalUserActiveOffMain,
  isServerBootstrapCompleteOffMain,
  readBetterAuthOffMain,
} from './identity-storage.js';
import type { BetterAuthServer } from './middleware.js';
import {
  type AuthRouteRateLimitStorage,
  createSignInLimiter,
  SIGN_IN_SOURCE_HEADER,
  type SignInLimiter,
  type SignInRefusalReason,
  signInSource,
} from './sign-in-limiter.js';

const LOCAL_DEVELOPMENT_SECRET = 'openkit-local-development-secret-at-least-32-characters';

const USER_DISABLED_MESSAGE = 'User is disabled.';

/** True only when Better Auth rejected password change for a wrong current password. */
async function isInvalidPasswordResponse(response: Response): Promise<boolean> {
  if (response.status !== 400) return false;
  try {
    const body: unknown = await response.clone().json();
    return (
      typeof body === 'object' &&
      body !== null &&
      'code' in body &&
      (body as { code?: unknown }).code === 'INVALID_PASSWORD'
    );
  } catch {
    return false;
  }
}

/** Names a refused sign-in for an administrator; the answer to the person stays as it is. */
async function signInRefusal(response: Response): Promise<SignInRefusalReason | null> {
  if (response.status < 400) return null;
  if (response.status === 401) return 'credentials';
  if (response.status === 429) return 'too-many-tries';
  if (response.status >= 500) return 'server-fault';
  if (response.status !== 403) return 'other';
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  const isDisabled =
    typeof body === 'object' &&
    body !== null &&
    'message' in body &&
    body.message === USER_DISABLED_MESSAGE;
  return isDisabled ? 'disabled' : 'other';
}

/** Today's refusal while server bootstrap has not been consumed. */
function refuseIncompleteServerBootstrap(): never {
  throw new APIError('FORBIDDEN', { message: 'Server bootstrap is incomplete.' });
}

function registrationInvalid(): never {
  throw new APIError('BAD_REQUEST', {
    message: 'Registration invitation is invalid or expired.',
    code: 'REGISTRATION_INVALID',
  });
}

function instant(value: unknown): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number' || typeof value === 'string') {
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Refuses oversized public fields before SDK native writes without changing its scalar/type policy. */
function enforceHumanInputLimits(input: { name?: unknown; email?: unknown }): void {
  for (const [value, schema] of [
    [input.name, HumanDisplayNameInputLimitSchema],
    [input.email, HumanEmailInputLimitSchema],
  ] as const) {
    if (typeof value !== 'string') continue;
    const result = schema.safeParse(value);
    if (!result.success)
      throw new APIError('BAD_REQUEST', {
        message: result.error.issues[0]?.message ?? 'Human input exceeds its declared limit.',
      });
  }
}

/**
 * Resolves the Better Auth secret for one deployment mode.
 *
 * @param env Process environment containing the optional deployment secret.
 * @param mode Resolved deployment mode.
 * @returns Deployment secret or the local-only development fallback.
 * @throws Error when server mode has no strong deployment secret.
 */
export function resolveBetterAuthSecret(env: NodeJS.ProcessEnv, mode: CoreMode): string {
  const secret = env.BETTER_AUTH_SECRET ?? LOCAL_DEVELOPMENT_SECRET;

  if (mode === 'server' && (!env.BETTER_AUTH_SECRET || secret.trim().length < 32)) {
    throw new Error('BETTER_AUTH_SECRET must contain at least 32 characters in server mode.');
  }

  return secret;
}

/**
 * Startup inputs owned by the NanoCore Better Auth adapter.
 */
interface CreateBetterAuthOptions {
  /** Environment overrides for deployment secrets and URL settings. */
  env?: NodeJS.ProcessEnv;
  /** Resolved deployment mode. */
  mode?: CoreMode;
  /** Startup settings for the bound address and callers without a runtime manager. */
  openKitConfig?: OpenKitConfig;
  /** Current policy for SDK calls outside an App request. */
  currentOpenKitConfig?: () => OpenKitConfig;
  /** Ensures product-owned personal scope before an active user's new session is recorded. */
  onActiveUserSession?: (userId: string) => Promise<void>;
  /** Optional per-route source table bound (defaults to 10,000 entries per route pool). */
  maxRouteEntries?: number;
  /** The limiter that the process shares with the administrator's sign-in read. */
  signInLimiter?: SignInLimiter;
}

type AuthFacade = Pick<ReturnType<typeof createSdk>, 'api' | 'options' | '$context'> &
  Required<Pick<BetterAuthServer, 'handler' | 'withAdmission'>>;

/**
 * Creates Better Auth with Core Drizzle reads and acknowledged native mutation stages.
 *
 * @param coreDb Data root whose Core database holds the accounts.
 * @param options Resolved startup mode, config, and environment.
 * @returns Better Auth server instance.
 * @throws Error when server mode has no strong deployment secret or active-user scope setup fails.
 */
export function createBetterAuth(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  options: CreateBetterAuthOptions = {}
): AuthFacade {
  const env = options.env ?? process.env;
  const mode = options.mode ?? 'local';
  const config = options.openKitConfig ?? {};
  const secret = resolveBetterAuthSecret(env, mode);
  const override = env.BETTER_AUTH_URL;
  const limiter =
    options.signInLimiter ??
    createSignInLimiter(coreDb, { maxRouteEntries: options.maxRouteEntries });
  // Bind settings are process-owned even when a reload requests another listener.
  const bindHost = resolveBindHost(env, mode, config);
  const reachableHost = bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost === '::' ? '::1' : bindHost;
  const urlHost = reachableHost.includes(':') ? `[${reachableHost}]` : reachableHost;
  const fallback = `http://${urlHost}:${resolveBindPort(env, config)}`;

  function snapshot(input: OpenKitConfig) {
    const baseURL = (override ?? input.server?.publicBaseUrl) || fallback;
    const trustedOrigins = [...(input.server?.cors?.origins ?? [])];
    const browserOrigins = [new URL(baseURL).origin, ...trustedOrigins];
    return {
      baseURL,
      trustedOrigins,
      browserOrigins,
      signup: input.auth?.signup?.enabled === true,
      hops: input.auth?.trustedProxyHops ?? 0,
    };
  }
  const requests = new AsyncLocalStorage<ReturnType<typeof snapshot>>();
  const current = () => requests.getStore() ?? snapshot(options.currentOpenKitConfig?.() ?? config);
  const create = (view: ReturnType<typeof snapshot>) =>
    createSdk(
      coreDb,
      mode,
      secret,
      options,
      view.baseURL,
      view.trustedOrigins,
      current,
      limiter.routeStorage
    );
  let sdk = create(current());
  function select(view = current()) {
    // Cookie security and URL construction are fixed by the SDK at initialization.
    if (sdk.options.baseURL !== view.baseURL) sdk = create(view);
    return sdk;
  }
  return {
    get api() {
      return select().api;
    },
    get options() {
      return select().options;
    },
    get $context() {
      return select().$context;
    },
    withAdmission<T>(input: OpenKitConfig, proceed: () => T): T {
      return requests.run(snapshot(input), proceed);
    },
    handler(request: Request, peerAddress?: string) {
      const view = current();
      const currentSdk = select(view);
      const handle = currentSdk.handler;
      return requests.run(view, async () => {
        const source = signInSource(request, peerAddress, view.hops);
        const headers = new Headers(request.headers);
        headers.delete(SIGN_IN_SOURCE_HEADER);
        headers.delete('x-forwarded-for');
        headers.delete('x-real-ip');
        headers.delete('forwarded');
        // An unavailable transport peer shares a conservative bucket, never an SDK limiter bypass.
        headers.set(SIGN_IN_SOURCE_HEADER, source ?? '0.0.0.0');
        const trusted = new Request(request, { headers });
        const pathname = new URL(trusted.url).pathname.replace(/\/+$/, '');
        const signIn = trusted.method === 'POST' && pathname === '/api/auth/sign-in/email';
        const changePassword =
          trusted.method === 'POST' && pathname === '/api/auth/change-password';
        let account: string | null = null;
        if (signIn) {
          account = await limiter.account(trusted);
        } else if (changePassword) {
          const verified = await currentSdk.api.getSession({
            headers: new Headers(trusted.headers),
            query: { disableRefresh: true },
          });
          const userId =
            verified?.user && verified.user.status !== 'disabled' ? verified.user.id : null;
          account =
            typeof userId === 'string' && userId.length > 0 ? limiter.userKey(userId) : null;
        }
        const retryAfter = signIn
          ? limiter.admit(account, 'sign-in')
          : changePassword
            ? limiter.admit(account, 'change-password')
            : null;
        if (signIn && retryAfter !== null) limiter.refused(account, 'too-many-tries');
        if (retryAfter !== null)
          return Response.json(
            { message: 'Too many requests. Please try again later.' },
            { status: 429, headers: { 'Retry-After': String(retryAfter) } }
          );
        const response = await handle(trusted);
        const refusal = signIn ? await signInRefusal(response) : null;
        if (refusal) limiter.refused(account, refusal);
        if (signIn && response.status === 401) {
          await limiter.failure(account, source, 'sign-in');
        } else if (changePassword && (await isInvalidPasswordResponse(response))) {
          await limiter.failure(account, source, 'change-password');
        }
        if (response.status === 429 && !response.headers.has('retry-after')) {
          response.headers.set('Retry-After', response.headers.get('x-retry-after') ?? '900');
        }
        return response;
      });
    },
  };
}

function createSdk(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  mode: CoreMode,
  secret: string,
  options: CreateBetterAuthOptions,
  baseURL: string,
  trustedOrigins: string[],
  current: () => { signup: boolean; browserOrigins: string[] },
  routeStorage: AuthRouteRateLimitStorage
) {
  const auth = betterAuth({
    baseURL,
    rateLimit: {
      enabled: true,
      customStorage: routeStorage,
      // Every authentication route is limited regardless of NODE_ENV; the SDK default would
      // restrict sign-in, sign-up, and password change to 3 per 10 seconds.
      customRules: {
        '/sign-in/*': { window: 900, max: 50 },
        '/change-password': { window: 900, max: 50 },
        '/sign-up/*': { window: 900, max: 50 },
        '/registration/complete': { window: 900, max: 50 },
        '/registration/lookup': { window: 900, max: 50 },
        // The open flag is not an attempt. false skips consume so it cannot share that budget.
        '/registration/open': false,
        // Read-only session checks stay clear for a 50-person team behind one unconfigured proxy.
        '/get-session': { window: 10, max: 300 },
      },
    },
    advanced: {
      ipAddress: { ipAddressHeaders: [SIGN_IN_SOURCE_HEADER], ipv6Subnet: 128 },
      trustedProxyHeaders: false,
      database: {
        generateId: ({ model }) => {
          // Better Auth uses logical names; the adapter can also pass the configured table name.
          switch (model) {
            case 'user':
            case 'users':
              return allocateEntityId('usr');
            case 'session':
            case 'sessions':
              return allocateEntityId('auth');
            case 'account':
            case 'accounts':
              return allocateEntityId('acct');
            case 'verification':
            case 'verifications':
              return allocateEntityId('verif');
            default:
              throw new Error('Authentication model has no identifier owner.');
          }
        },
      },
    },
    // An administrator decides who gets back into an account; the library's own reset stays closed.
    disabledPaths: ['/request-password-reset', '/reset-password'],
    database: nativeBetterAuthAdapter(coreDb, mode === 'server'),
    databaseHooks: {
      account: {
        delete: {
          before: async (account, context) => {
            const current = context?.context.session;
            if (!current)
              throw new APIError('UNAUTHORIZED', { message: 'Unauthorized', code: 'UNAUTHORIZED' });
            await commitBetterAuthStage(coreDb, {
              kind: 'account-unlink',
              accountId: account.id,
              userId: current.user.id,
              sessionToken: current.session.token,
              freshAgeSeconds: context.context.sessionConfig.freshAge,
              allowUnlinkingAll:
                context.context.options.account?.accountLinking?.allowUnlinkingAll ?? false,
            });
            // The SDK ignores deleteAccount's return. Suppress its default writer only after FULL ACK.
            return false;
          },
        },
      },
      user: {
        create: {
          before: async (user) => {
            if (mode === 'server' && !(await isServerBootstrapCompleteOffMain(coreDb.dataRoot))) {
              refuseIncompleteServerBootstrap();
            }
            enforceHumanInputLimits(user);
          },
        },
        update: {
          before: async (user) => {
            // Keep SDK session admission first and do not revalidate retained email on a profile edit.
            if (typeof user.name !== 'string') {
              enforceHumanInputLimits({ name: user.name });
              return;
            }
            const name = user.name.trim();
            const result = HumanDisplayNameInputLimitSchema.min(1).safeParse(name);
            if (!result.success) {
              throw new APIError('BAD_REQUEST', {
                message:
                  result.error.issues[0]?.message ?? 'Human input exceeds its declared limit.',
              });
            }
            if (name !== user.name) return { data: { name } };
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            if (!(await isCanonicalUserActiveOffMain(coreDb.dataRoot, session.userId))) {
              throw new APIError('FORBIDDEN', { message: USER_DISABLED_MESSAGE });
            }
            await options.onActiveUserSession?.(session.userId);
          },
        },
      },
    },
    emailAndPassword: {
      get disableSignUp() {
        return !current().signup;
      },
      enabled: true,
      // Creation is bounded below; verification must still accept retained passwords.
      maxPasswordLength: Number.MAX_SAFE_INTEGER,
    },
    plugins: [
      {
        id: 'openkit-auth-inputs',
        endpoints: {
          completeRegistration: createAuthEndpoint(
            '/registration/complete',
            {
              method: 'POST',
              body: CompleteRegistrationRequestSchema,
            },
            async ({ body, context }) => {
              if (mode !== 'server') throw new APIError('FORBIDDEN');
              await commitBetterAuthStage(coreDb, {
                kind: 'registration-complete',
                digest: registrationDigest(body.code),
                name: body.name,
                passwordHash: await context.password.hash(body.password),
              });
              return { success: true as const };
            }
          ),
          lookupRegistration: createAuthEndpoint(
            '/registration/lookup',
            {
              method: 'POST',
              body: RegistrationLookupRequestSchema,
            },
            async ({ body }) => {
              if (mode !== 'server') throw new APIError('FORBIDDEN');
              if (!(await isServerBootstrapCompleteOffMain(coreDb.dataRoot))) registrationInvalid();
              const found = await readBetterAuthOffMain(coreDb.dataRoot, {
                action: 'findOne',
                model: 'verification',
                where: [
                  {
                    field: 'identifier',
                    value: `registration:${registrationDigest(body.code)}`,
                  },
                ],
              });
              if (found.kind !== 'one') {
                throw new Error('Registration lookup read was not one record.');
              }
              const row = found.record;
              const email =
                row && typeof row.value === 'string' ? row.value.trim().toLowerCase() : '';
              const expiresMs = instant(row?.expiresAt);
              if (!email || expiresMs === null || expiresMs <= Date.now()) registrationInvalid();
              const account = await readBetterAuthOffMain(coreDb.dataRoot, {
                action: 'findOne',
                model: 'user',
                where: [{ field: 'email', value: email, mode: 'insensitive' }],
              });
              if (account.kind !== 'one') {
                throw new Error('Registration lookup read was not one record.');
              }
              if (account.record) registrationInvalid();
              return { email, expiresAt: new Date(expiresMs).toISOString() };
            }
          ),
          registrationOpen: createAuthEndpoint(
            '/registration/open',
            { method: 'GET' },
            async () => ({
              open: current().signup,
            })
          ),
        },
        hooks: {
          before: [
            {
              matcher: (context) => context.path === '/sign-up/email',
              handler: createAuthMiddleware(async () => {
                // disableSignUp rejects inside the route, before the user-create hook.
                if (
                  mode === 'server' &&
                  !(await isServerBootstrapCompleteOffMain(coreDb.dataRoot))
                ) {
                  refuseIncompleteServerBootstrap();
                }
              }),
            },
            {
              matcher: (context) =>
                // Server-only setPassword has no public path in the hook context.
                context.path === undefined ||
                ['/sign-up/email', '/change-password'].includes(context.path),
              handler: createAuthMiddleware(async (context) => {
                const value =
                  context.path === '/sign-up/email'
                    ? context.body?.password
                    : context.body?.newPassword;
                if (typeof value !== 'string') return;
                const result = HumanCreationPasswordInputLimitSchema.safeParse(value);
                if (!result.success)
                  throw new APIError('BAD_REQUEST', {
                    message: result.error.issues[0]?.message ?? 'New password is too long.',
                    code: 'PASSWORD_TOO_LONG',
                  });
              }),
            },
          ],
        },
      },
      {
        id: 'openkit-configured-origins',
        init: (context) => {
          // The SDK recomputes ambient origins on its shared context before each HTTP request.
          // Keep the operator snapshot fixed, including while another request awaits its body.
          Object.defineProperty(context, 'trustedOrigins', {
            enumerable: true,
            get: () => [...current().browserOrigins],
            set: () => {
              // SDK recomputation cannot replace the validated deployment snapshot.
            },
          });
        },
      },
    ],
    secret,
    trustedOrigins,
    user: {
      modelName: 'users',
      fields: {
        name: 'displayName',
        emailVerified: 'emailVerified',
        createdAt: 'createdAt',
        updatedAt: 'updatedAt',
      },
      additionalFields: {
        kind: {
          type: ['local', 'human'],
          required: false,
          defaultValue: 'human',
          input: false,
        },
        lastSeenAt: {
          type: 'string',
          required: false,
          input: false,
        },
        status: {
          type: ['active', 'disabled'],
          required: false,
          defaultValue: 'active',
          input: false,
        },
        disabledAt: {
          type: 'string',
          required: false,
          input: false,
        },
      },
    },
  });
  return auth;
}
