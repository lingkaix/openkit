import { createHash } from 'node:crypto';
import { getCurrentAuthContext } from '@better-auth/core/context';
import { isRecord } from '@openkit/protocol';
import { createAdapterFactory } from 'better-auth/adapters';
import { APIError } from 'better-auth/api';
import { OperationError } from '../operation-error.js';
import type { CoreDb } from '../storage/db.js';
import {
  BETTER_AUTH_REFUSALS,
  BetterAuthNativeError,
  type ControlBetterAuthActor,
  type ControlBetterAuthInput,
  ControlBetterAuthInputSchema,
} from './better-auth-codecs.js';
import { type BetterAuthReadQuery, BetterAuthReadQuerySchema } from './better-auth-native.js';
import { readBetterAuthOffMain, writeBetterAuthOffMain } from './identity-storage.js';

/** One awaited SDK SQL stage routed 100% off-Main through Identity's storage operation. */
export async function commitBetterAuthStage(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: ControlBetterAuthInput
) {
  const context = await getCurrentAuthContext().catch(() => null);
  const authenticated =
    context?.method === 'POST' &&
    ((input.kind === 'profile-update' && context.path === '/update-user') ||
      (input.kind === 'account-password-update' && context.path === '/change-password') ||
      (input.kind === 'user-sessions-delete' &&
        ['/change-password', '/revoke-sessions'].includes(context.path ?? '')) ||
      (input.kind === 'session-delete' &&
        ['/revoke-session', '/revoke-other-sessions'].includes(context.path ?? '')));
  const virtualPassword =
    ['credential-account-create', 'account-password-update'].includes(input.kind) &&
    context?.method === 'POST' &&
    context.path === 'virtual:' &&
    context.context.session;
  let actor: ControlBetterAuthActor | undefined;
  if (authenticated || virtualPassword) {
    const current = context?.context.session;
    if (!current) {
      throw new APIError('UNAUTHORIZED', { message: 'Unauthorized', code: 'UNAUTHORIZED' });
    }
    actor = { userId: current.user.id, sessionToken: current.session.token };
  }
  const admitted = ControlBetterAuthInputSchema.parse({
    ...input,
    ...(actor ? { actor } : {}),
    ...(virtualPassword && input.kind === 'account-password-update'
      ? { requireUnsetPassword: true }
      : {}),
    ...(context?.path === '/change-password' && context.body?.revokeOtherSessions === true
      ? input.kind === 'user-sessions-delete'
        ? { retainActorSession: true }
        : input.kind === 'account-password-update'
          ? { revokeActorSession: true }
          : {}
      : {}),
    ...(input.kind === 'session-delete' && context?.method === 'GET'
      ? { requireExpired: true }
      : {}),
    ...(input.kind === 'session-refresh' && context?.method === 'GET'
      ? { requireUnexpired: true }
      : {}),
  });

  const outcome = await writeBetterAuthOffMain(coreDb.dataRoot, admitted);
  if (outcome.ok) {
    return outcome.result;
  }
  const nativeError = new BetterAuthNativeError(outcome.refusal);
  const refusal = BETTER_AUTH_REFUSALS[outcome.refusal];
  if (input.kind === 'session-owned-delete' || input.kind === 'registration-invite') {
    throw new OperationError(outcome.refusal, refusal.message, refusal.status, {
      cause: nativeError,
    });
  }
  throw new APIError(
    refusal.status === 403 ? 'FORBIDDEN' : refusal.status === 401 ? 'UNAUTHORIZED' : 'BAD_REQUEST',
    { message: refusal.message, ...('apiCode' in refusal ? { code: refusal.apiCode } : {}) }
  );
}

function normalizeWhereInput(
  where:
    | {
        field: string;
        value: unknown;
        operator?: string | undefined;
        connector?: string | undefined;
        mode?: string | undefined;
      }[]
    | undefined
): BetterAuthReadQuery['where'] {
  if (!where || where.length === 0) return undefined;
  return where.map((item) => ({
    field: item.field,
    value: item.value as NonNullable<BetterAuthReadQuery['where']>[number]['value'],
    ...(item.operator !== undefined
      ? { operator: item.operator as NonNullable<BetterAuthReadQuery['where']>[number]['operator'] }
      : {}),
    ...(item.connector !== undefined
      ? {
          connector: item.connector as NonNullable<
            BetterAuthReadQuery['where']
          >[number]['connector'],
        }
      : {}),
    ...(item.mode !== undefined
      ? { mode: item.mode as NonNullable<BetterAuthReadQuery['where']>[number]['mode'] }
      : {}),
  }));
}

/** Routes EVERY Better Auth read and write off-Main through Identity's registered storage operations. */
export function nativeBetterAuthAdapter(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  requireBootstrap: boolean
) {
  const unsupported = (): never => {
    throw new Error('Authentication operation has no configured owner.');
  };

  return createAdapterFactory({
    config: {
      adapterId: 'openkit-core-storage',
      adapterName: 'OpenKit Core Storage Adapter',
      supportsUUIDs: false,
      supportsJSON: false,
      supportsArrays: false,
      transaction: false,
      customTransformOutput: ({ data, fieldAttributes }) =>
        fieldAttributes.type === 'date' && data !== null && data !== undefined
          ? new Date(data)
          : data,
    },
    adapter: () => ({
      findOne: async <T>({
        model,
        where,
      }: {
        model: string;
        where: Parameters<typeof normalizeWhereInput>[0];
      }) => {
        const query = BetterAuthReadQuerySchema.parse({
          action: 'findOne',
          model,
          ...(where && where.length > 0 ? { where: normalizeWhereInput(where) } : {}),
        });
        const reply = await readBetterAuthOffMain(coreDb.dataRoot, query);
        return (reply.kind === 'one' ? reply.record : null) as T | null;
      },
      findMany: async <T>({
        model,
        where,
        limit,
        sortBy,
        offset,
      }: {
        model: string;
        where?: Parameters<typeof normalizeWhereInput>[0] | undefined;
        limit: number;
        sortBy?: { field: string; direction: 'asc' | 'desc' } | undefined;
        offset?: number | undefined;
      }) => {
        const query = BetterAuthReadQuerySchema.parse({
          action: 'findMany',
          model,
          ...(where && where.length > 0 ? { where: normalizeWhereInput(where) } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(sortBy !== undefined ? { sortBy } : {}),
        });
        const reply = await readBetterAuthOffMain(coreDb.dataRoot, query);
        return (reply.kind === 'many' ? reply.records : []) as T[];
      },
      count: async ({
        model,
        where,
      }: {
        model: string;
        where?: Parameters<typeof normalizeWhereInput>[0] | undefined;
      }) => {
        const query = BetterAuthReadQuerySchema.parse({
          action: 'count',
          model,
          ...(where && where.length > 0 ? { where: normalizeWhereInput(where) } : {}),
        });
        const reply = await readBetterAuthOffMain(coreDb.dataRoot, query);
        return reply.kind === 'count' ? reply.count : 0;
      },
      create: async <T extends Record<string, unknown>>({
        model,
        data,
      }: {
        model: string;
        data: T;
      }) => {
        const input =
          model === 'users'
            ? { kind: 'human-create', record: data, requireBootstrap }
            : model === 'session'
              ? { kind: 'session-create', record: data }
              : model === 'account'
                ? { kind: 'credential-account-create', record: data }
                : unsupported();
        const result = await commitBetterAuthStage(
          coreDb,
          ControlBetterAuthInputSchema.parse(input)
        );
        return result.kind === 'mutation' || result.record === null
          ? unsupported()
          : (result.record as unknown as T);
      },
      update: async <T>({
        model,
        where,
        update: value,
      }: {
        model: string;
        where: Parameters<typeof predicate>[0];
        update: T;
      }) => {
        if (!isRecord(value)) return unsupported();
        const update = value;
        const keys = Object.keys(update).filter((key) => update[key] !== undefined);
        const exact = (allowed: string[]) => keys.every((key) => allowed.includes(key));
        let input: unknown;
        if (model === 'session' && exact(['expiresAt', 'updatedAt'])) {
          input = { kind: 'session-refresh', token: predicate(where, 'token'), ...update };
        } else if (
          model === 'users' &&
          (exact(['displayName', 'updatedAt']) || exact(['displayName', 'image', 'updatedAt']))
        ) {
          input = { kind: 'profile-update', userId: predicate(where, 'id'), ...update };
        } else if (model === 'users' && exact(['email', 'emailVerified', 'updatedAt'])) {
          input =
            update.email === undefined
              ? {
                  kind: 'user-mark-verified',
                  email: predicate(where, 'email'),
                  updatedAt: update.updatedAt,
                }
              : {
                  kind: 'user-address-replace',
                  userId: predicate(where, 'id'),
                  nextEmail: update.email,
                  emailVerified: update.emailVerified,
                  updatedAt: update.updatedAt,
                };
          if (update.email === undefined && update.emailVerified !== true) unsupported();
        } else if (model === 'account' && exact(['password', 'updatedAt'])) {
          input = { kind: 'account-password-update', accountId: predicate(where, 'id'), ...update };
        } else {
          return unsupported();
        }
        const result = await commitBetterAuthStage(
          coreDb,
          ControlBetterAuthInputSchema.parse(input)
        );
        return result.kind === 'mutation' ? unsupported() : (result.record as T | null);
      },
      updateMany: async ({ model, where, update }) => {
        if (
          model !== 'account' ||
          Object.keys(update).some((key) => !['password', 'updatedAt'].includes(key))
        ) {
          return unsupported();
        }
        if (where.length !== 3) return unsupported();
        const userId = predicate(
          where.filter((item) => item.field === 'userId'),
          'userId'
        );
        if (
          predicate(
            where.filter((item) => item.field === 'providerId'),
            'providerId'
          ) !== 'credential' ||
          predicate(
            where.filter((item) => item.field === 'accountId'),
            'accountId'
          ) !== userId
        ) {
          return unsupported();
        }
        const result = await commitBetterAuthStage(
          coreDb,
          ControlBetterAuthInputSchema.parse({ kind: 'user-passwords-update', userId, ...update })
        );
        if (result.kind !== 'mutation') return unsupported();
        return result.changes;
      },
      delete: async ({ model, where }) => {
        const input =
          model === 'session'
            ? { kind: 'session-delete', token: predicate(where, 'token') }
            : model === 'verification'
              ? { kind: 'verification-delete', identifier: predicate(where, 'identifier') }
              : unsupported();
        await commitBetterAuthStage(coreDb, ControlBetterAuthInputSchema.parse(input));
      },
      deleteMany: async ({ model, where }) => {
        const input =
          model === 'session'
            ? { kind: 'user-sessions-delete', userId: predicate(where, 'userId') }
            : model === 'verification'
              ? where[0]?.field === 'identifier'
                ? { kind: 'verification-delete', identifier: predicate(where, 'identifier') }
                : {
                    kind: 'expired-verifications-delete',
                    before: predicate(where, 'expiresAt', 'lt'),
                  }
              : unsupported();
        const result = await commitBetterAuthStage(
          coreDb,
          ControlBetterAuthInputSchema.parse(input)
        );
        return result.kind === 'mutation' ? result.changes : unsupported();
      },
      consumeOne: async <T>({
        model,
        where,
      }: {
        model: string;
        where: Parameters<typeof predicate>[0];
      }) => {
        if (model !== 'verification') return unsupported();
        const result = await commitBetterAuthStage(
          coreDb,
          ControlBetterAuthInputSchema.parse({
            kind: 'verification-consume',
            verificationId: predicate(where, 'id'),
          })
        );
        return result.kind === 'verification' ? (result.record as T | null) : unsupported();
      },
    }),
  });
}

/** Classifies one exact configured predicate locally; no generic predicate crosses the wire. */
function predicate(
  where: {
    field: string;
    value: unknown;
    operator?: string | undefined;
    connector?: string | undefined;
    mode?: string | undefined;
  }[],
  field: string,
  operator = 'eq'
): unknown {
  const item = where[0];
  if (
    where.length !== 1 ||
    item?.field !== field ||
    (item.operator ?? 'eq') !== operator ||
    (item.connector ?? 'AND') !== 'AND' ||
    (item.mode ?? 'sensitive') !== 'sensitive'
  ) {
    throw new Error('Authentication predicate has no configured owner.');
  }
  return item.value;
}

/** The private writer and verification store receive only the digest of a setup code. */
export function registrationDigest(code: string) {
  return createHash('sha256').update(code).digest('hex');
}
