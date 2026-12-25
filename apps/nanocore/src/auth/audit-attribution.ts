import {
  type ActorRef,
  type AuditEvent,
  DELEGATED_BY_MAX_ENTRIES,
  type DelegatedBy,
  DelegatedBySchema,
  responsibleUserIdForActor,
  validateDelegatedByRelationship,
} from '@openkit/protocol';
import { z } from 'zod';
import { OperationError } from '../operation-error.js';
import type { OpenKitAccessTokenRecord } from './access-token-store.js';
import type { Actor } from './identity.js';

/** Refusal returned once at hand-over before a new Turn starts when delegation exceeds the depth bound. */
export const DELEGATION_DEPTH_EXCEEDED = {
  code: 'delegation_depth_exceeded',
  message: `This work has already been handed on ${DELEGATED_BY_MAX_ENTRIES} times, which is the limit, so no new Turn was started. Have a person start the next step directly.`,
  status: 409,
} as const;

/** Verified inputs for computing `delegatedBy` at admission or hand-over. */
export type DelegationAttributionInput =
  | {
      /** Direct admission of an authenticated caller, automation, or Coordinator acting directly for a person. */
      readonly kind: 'direct';
      readonly actor: ActorRef;
    }
  | {
      /** Hand-over from a verified previous actor and its recorded `delegatedBy` chain. */
      readonly kind: 'handover';
      readonly actor: ActorRef;
      readonly previousActor: ActorRef;
      readonly previousDelegatedBy: readonly ActorRef[] | undefined;
    };

const ValidatedDelegationPairSchema = z
  .object({
    actor: z.custom<ActorRef>(() => true),
    delegatedBy: DelegatedBySchema,
  })
  .superRefine((pair, context) =>
    validateDelegatedByRelationship(pair.actor, pair.delegatedBy, context)
  );

function delegationConflict(message: string): never {
  throw new OperationError('delegation_attribution_conflict', message, 409);
}

/**
 * Single owner that builds `delegatedBy` from verified admission or hand-over facts.
 *
 * - Returns `undefined` when `actor` is a User or has no `responsibleUserId` (Core system actor).
 * - On hand-over from a non-User actor whose `previousDelegatedBy` is absent (pre-update Turn or
 *   older backup), leaves `delegatedBy` absent and never guesses or stops work.
 * - Refuses contradictions between verified facts at admission, and refuses hand-overs that would
 *   exceed 8 entries before the new Turn starts.
 */
export function resolveDelegatedBy(input: DelegationAttributionInput): DelegatedBy | undefined {
  const { actor } = input;
  if (input.kind === 'direct') {
    if (actor.kind === 'user' || actor.responsibleUserId === null) return undefined;
    return [{ kind: 'user', id: actor.responsibleUserId }];
  }
  const { previousActor, previousDelegatedBy } = input;
  if (actor.kind === 'user') {
    if (previousDelegatedBy !== undefined) {
      delegationConflict('A User actor cannot carry delegatedBy.');
    }
    return undefined;
  }
  if (actor.responsibleUserId === null) return undefined;
  const previousUserId = responsibleUserIdForActor(previousActor);
  if (previousUserId !== actor.responsibleUserId) {
    delegationConflict('Delegation hand-over responsible user contradicts the acting actor.');
  }
  if (previousActor.kind === 'user') {
    if (previousDelegatedBy !== undefined) {
      delegationConflict('A User actor cannot carry delegatedBy.');
    }
    return [previousActor];
  }
  if (previousDelegatedBy === undefined) {
    // Missing link (pre-update Turn or older backup): leave absent and let work go on.
    return undefined;
  }
  if (
    !ValidatedDelegationPairSchema.safeParse({
      actor: previousActor,
      delegatedBy: previousDelegatedBy,
    }).success
  ) {
    delegationConflict('Previous delegation chain contradicts its actor.');
  }
  if (previousDelegatedBy.length + 1 > DELEGATED_BY_MAX_ENTRIES) {
    throw new OperationError(
      DELEGATION_DEPTH_EXCEEDED.code,
      DELEGATION_DEPTH_EXCEEDED.message,
      DELEGATION_DEPTH_EXCEEDED.status
    );
  }
  return [previousActor, ...previousDelegatedBy];
}

/** Keeps authentication method and the presented Token or canonical browser session record id, never credential material. */
export function auditAuthenticationFromActor(
  actor: Actor
): NonNullable<AuditEvent['authentication']> {
  return {
    credentialKind: actor.kind,
    credentialId:
      actor.kind === 'token'
        ? (actor.tokenId ?? null)
        : actor.kind === 'session'
          ? (actor.sessionId ?? actor.adminTokenId ?? null)
          : null,
  };
}

/** Presenting an administrator credential identifies the operator, regardless of its current grant. */
export function accessTokenActor(token: OpenKitAccessTokenRecord) {
  return token.scope === 'server-admin' || token.principalRef
    ? {
        kind: 'integration' as const,
        id: token.principalRef?.id ?? token.tokenId,
        responsibleUserId: token.ownerUserId,
      }
    : { kind: 'user' as const, id: token.ownerUserId };
}
