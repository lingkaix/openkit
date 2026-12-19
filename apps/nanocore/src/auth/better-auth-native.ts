import { allocateEntityId } from '@openkit/protocol';
import { and, eq, gte, like, lt, ne, sql } from 'drizzle-orm';
import { assertControlProductWriter } from '../storage/control-product-writer.js';
import { presentControlFacts } from '../storage/control-store-input.js';
import type { CoreDb } from '../storage/db.js';
import { account, session, users, verification } from '../storage/schema/better-auth/index.js';
import { auditAuthenticationFromActor } from './audit-attribution.js';
import {
  BetterAuthNativeError,
  type ControlBetterAuthActor,
  type ControlBetterAuthInput,
  type ControlBetterAuthResult,
} from './better-auth-codecs.js';
import { isServerBootstrapComplete } from './bootstrap-token.js';
import { isCanonicalUserActive } from './canonical-user-records.js';
import {
  currentAccessTokenActor,
  evaluateProductAuthorization,
  isCurrentDeploymentAdministrator,
  permitsNativeEntry,
} from './operation-authorizer.js';

/** Applies one configured SDK stage in the existing native Core savepoint, without async callbacks. */
export function applyControlBetterAuth(
  coreDb: CoreDb,
  input: ControlBetterAuthInput,
  auditInvitation: (event: {
    actor: ReturnType<typeof currentAccessTokenActor>;
    authentication: ReturnType<typeof auditAuthenticationFromActor>;
    invitationId: string;
  }) => void
): ControlBetterAuthResult {
  assertControlProductWriter(coreDb.sqlite);
  const db = coreDb.db;
  if (input.kind === 'registration-invite' || input.kind === 'registration-complete') {
    if (!isServerBootstrapComplete(coreDb)) throw new BetterAuthNativeError('bootstrap_incomplete');
    const identifier = 'registration:' + input.digest;
    const alreadyRegistered = (email: string) =>
      db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(trim(${users.email})) = ${email}`)
        .get() !== undefined;
    if (input.kind === 'registration-invite') {
      const actor = presentControlFacts(input.requestActor);
      if (
        !permitsNativeEntry(coreDb, actor, 'user.registration-invite') ||
        !isCurrentDeploymentAdministrator(coreDb, actor) ||
        evaluateProductAuthorization(coreDb, actor, { kind: 'server' }, 'api.call', true).effect !==
          'allow'
      )
        throw new BetterAuthNativeError('registration_forbidden');
      if (input.expiresAt.getTime() <= Date.now())
        throw new BetterAuthNativeError('registration_expiry_invalid');
      const email = input.email.toLowerCase();
      if (alreadyRegistered(email)) throw new BetterAuthNativeError('registration_unavailable');
      // Replacement invalidates an undelivered invitation without affecting other verification purposes.
      db.delete(verification)
        .where(and(like(verification.identifier, 'registration:%'), eq(verification.value, email)))
        .run();
      const invitationId = allocateEntityId('verif');
      const result = db
        .insert(verification)
        .values({ id: invitationId, identifier, value: email, expiresAt: input.expiresAt })
        .run();
      auditInvitation({
        actor:
          actor.kind === 'token'
            ? currentAccessTokenActor(coreDb, actor)
            : { kind: 'user', id: actor.userId },
        authentication: auditAuthenticationFromActor(actor),
        invitationId,
      });
      return { kind: 'mutation', ...result };
    }
    // The native savepoint commits redemption, User and credential together or rolls them all back.
    const invitation = db
      .delete(verification)
      .where(eq(verification.identifier, identifier))
      .returning()
      .get();
    if (
      !invitation ||
      invitation.expiresAt.getTime() <= Date.now() ||
      alreadyRegistered(invitation.value)
    )
      throw new BetterAuthNativeError('registration_invalid');
    const userId = allocateEntityId('usr');
    db.insert(users)
      .values({ id: userId, email: invitation.value, displayName: input.name, kind: 'human' })
      .run();
    const result = db
      .insert(account)
      .values({
        id: allocateEntityId('acct'),
        accountId: userId,
        userId,
        providerId: 'credential',
        password: input.passwordHash,
      })
      .run();
    return { kind: 'mutation', ...result };
  }
  if (input.kind === 'session-owned-delete') {
    const requestActor = presentControlFacts(input.requestActor);
    if (
      evaluateProductAuthorization(coreDb, requestActor, { kind: 'user' }, 'api.call', true)
        .effect !== 'allow'
    )
      throw new BetterAuthNativeError('session_invalid');
    return {
      kind: 'mutation',
      ...db
        .delete(session)
        .where(and(eq(session.id, input.sessionId), eq(session.userId, requestActor.userId)))
        .run(),
    };
  }
  const actor = 'actor' in input ? input.actor : undefined;
  if (actor) {
    requireCurrentSession(coreDb, actor);
    const targetUser =
      'userId' in input
        ? input.userId
        : input.kind === 'credential-account-create'
          ? input.record.userId
          : undefined;
    if (targetUser !== undefined && targetUser !== actor.userId)
      throw new BetterAuthNativeError('session_invalid');
  }
  switch (input.kind) {
    case 'human-create':
      if (input.requireBootstrap && !isServerBootstrapComplete(coreDb))
        throw new BetterAuthNativeError('bootstrap_incomplete');
      return {
        kind: 'user',
        record: db.insert(users).values(input.record).returning().get() ?? null,
      };
    case 'credential-account-create':
      if (
        actor &&
        db
          .select()
          .from(account)
          .where(eq(account.userId, actor.userId))
          .limit(100)
          .all()
          .some((row) => row.providerId === 'credential' && row.password)
      )
        throw new BetterAuthNativeError('password_already_set');
      return {
        kind: 'account',
        record: db.insert(account).values(input.record).returning().get() ?? null,
      };
    case 'session-create':
      if (!isCanonicalUserActive(coreDb, input.record.userId))
        throw new BetterAuthNativeError('user_disabled');
      return {
        kind: 'session',
        record: db.insert(session).values(input.record).returning().get() ?? null,
      };
    case 'session-refresh':
      return {
        kind: 'session',
        record:
          db
            .update(session)
            .set({ expiresAt: input.expiresAt, updatedAt: input.updatedAt })
            .where(
              and(
                eq(session.token, input.token),
                input.requireUnexpired ? gte(session.expiresAt, new Date()) : undefined
              )
            )
            .returning()
            .get() ?? null,
      };
    case 'profile-update':
      return {
        kind: 'user',
        record:
          db
            .update(users)
            .set({
              displayName: input.displayName === undefined ? undefined : sql`${input.displayName}`,
              image: input.image === undefined ? undefined : sql`${input.image}`,
              updatedAt: input.updatedAt,
            })
            .where(eq(users.id, input.userId))
            .returning()
            .get() ?? null,
      };
    case 'account-password-update': {
      if (actor) {
        const selected = db.select().from(account).where(eq(account.id, input.accountId)).get();
        if (
          !selected ||
          selected.userId !== actor.userId ||
          selected.providerId !== 'credential' ||
          selected.accountId !== actor.userId ||
          (!input.requireUnsetPassword && !selected.password)
        )
          throw new BetterAuthNativeError('credential_account_not_found');
        if (input.requireUnsetPassword && selected.password)
          throw new BetterAuthNativeError('password_already_set');
      }
      const result: ControlBetterAuthResult = {
        kind: 'account',
        record:
          db
            .update(account)
            .set({ password: input.password, updatedAt: input.updatedAt })
            .where(
              and(
                eq(account.id, input.accountId),
                actor
                  ? and(
                      eq(account.userId, actor.userId),
                      eq(account.providerId, 'credential'),
                      eq(account.accountId, actor.userId)
                    )
                  : undefined
              )
            )
            .returning()
            .get() ?? null,
      };
      // 1.7 revokes other sessions first. Keep the initiating session current through this effect.
      if (actor && input.revokeActorSession)
        db.delete(session).where(eq(session.token, actor.sessionToken)).run();
      return result;
    }
    case 'user-passwords-update': {
      const result = db
        .update(account)
        .set({ password: input.password, updatedAt: input.updatedAt })
        .where(
          and(
            eq(account.userId, input.userId),
            eq(account.providerId, 'credential'),
            eq(account.accountId, input.userId)
          )
        )
        .run();
      return { kind: 'mutation', ...result };
    }
    case 'session-delete':
      return {
        kind: 'mutation',
        ...db
          .delete(session)
          .where(
            and(
              eq(session.token, input.token),
              input.requireExpired ? lt(session.expiresAt, new Date()) : undefined,
              actor ? eq(session.userId, actor.userId) : undefined
            )
          )
          .run(),
      };
    case 'user-sessions-delete':
      return {
        kind: 'mutation',
        ...db
          .delete(session)
          .where(
            and(
              eq(session.userId, input.userId),
              actor && input.retainActorSession ? ne(session.token, actor.sessionToken) : undefined
            )
          )
          .run(),
      };
    case 'expired-verifications-delete':
      return {
        kind: 'mutation',
        ...db.delete(verification).where(lt(verification.expiresAt, input.before)).run(),
      };
    case 'verification-consume':
      return {
        kind: 'verification',
        record:
          db
            .delete(verification)
            .where(eq(verification.id, input.verificationId))
            .returning()
            .get() ?? null,
      };
    case 'verification-delete':
      return {
        kind: 'mutation',
        ...db.delete(verification).where(eq(verification.identifier, input.identifier)).run(),
      };
    case 'user-mark-verified':
      return {
        kind: 'user',
        record:
          db
            .update(users)
            .set({ emailVerified: true, updatedAt: input.updatedAt })
            .where(eq(users.email, input.email))
            .returning()
            .get() ?? null,
      };
    case 'user-address-replace':
      return {
        kind: 'user',
        record:
          db
            .update(users)
            .set({
              email: input.nextEmail,
              emailVerified: input.emailVerified,
              updatedAt: input.updatedAt,
            })
            .where(eq(users.id, input.userId))
            .returning()
            .get() ?? null,
      };
    case 'account-unlink': {
      const selected = db.select().from(account).where(eq(account.id, input.accountId)).get();
      // SDK deleteWithHooks does nothing if its previously selected row is already absent.
      if (!selected) return { kind: 'mutation', changes: 0, lastInsertRowid: 0 };
      const current = requireCurrentSession(coreDb, {
        userId: input.userId,
        sessionToken: input.sessionToken,
      });
      const now = Date.now();
      if (
        input.freshAgeSeconds !== 0 &&
        now - current.createdAt.getTime() >= input.freshAgeSeconds * 1000
      )
        throw new BetterAuthNativeError('session_not_fresh');
      if (selected.userId !== input.userId) throw new BetterAuthNativeError('account_not_found');
      const count = db
        .select({ n: sql<number>`count(*)` })
        .from(account)
        .where(eq(account.userId, input.userId))
        .get()!.n;
      if (count === 1 && !input.allowUnlinkingAll) throw new BetterAuthNativeError('last_account');
      return {
        kind: 'mutation',
        ...db.delete(account).where(eq(account.id, input.accountId)).run(),
      };
    }
  }
}

/** Repeats the original SDK session predicate at the effect after native preparation/FIFO waiting. */
function requireCurrentSession(coreDb: CoreDb, actor: ControlBetterAuthActor) {
  const current = coreDb.db
    .select()
    .from(session)
    .where(eq(session.token, actor.sessionToken))
    .get();
  if (!current || current.userId !== actor.userId || current.expiresAt.getTime() < Date.now())
    throw new BetterAuthNativeError('session_invalid');
  return current;
}
