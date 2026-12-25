import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type ActorRef,
  AgentIdSchema,
  type PolicyPrincipalV1Schema,
  PolicySubjectV1Schema,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';
import type { z } from 'zod';
import { accessTokenActor } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import {
  type AuthorityDataRoot,
  assertAuthoritySnapshotLoaded,
  currentWorkspaceAuthority,
  isCanonicalUserActive,
  isUsablePresentedCredential,
  peopleBehind,
  readCanonicalUserKind,
  readTokenFromAuthoritySnapshot,
  type WorkspaceAuthority,
  type WorkspaceAuthorityOptions,
} from '../auth/operation-authorizer.js';
import type { WorkspaceAuthorityActorInput } from '../auth/workspace-membership-context.js';
import {
  type WorkspaceMembershipQuerySelector,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import { GOAL_COORDINATOR_AGENT_ID } from '../runtime/core-run-turns.js';

/** Pre-loaded off-Main scheduler admission record required to authorize a Worker entry without Main SQLite reads. */
export interface SchedulerAdmissionAuthorityRecord {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly triggerActor: ActorRef;
  readonly serverAdminTokenId: string | null;
  readonly credentialRef?:
    | {
        readonly kind: 'token' | 'session';
        readonly id: string;
      }
    | null
    | undefined;
}

/**
 * What still decides about an approved call when its Turn can be over. A browser session ends by
 * itself, so the person decides then. A Token ends because somebody withdrew it, so it still counts.
 */
export const admissionOfApprovedCall = (
  admission: SchedulerAdmissionAuthorityRecord
): SchedulerAdmissionAuthorityRecord =>
  admission.credentialRef?.kind === 'session' ? { ...admission, credentialRef: null } : admission;

/** Compares immutable ActorRef fields without relying on JSON key order. */
function sameActorRef(left: ActorRef, right: ActorRef): boolean {
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    (left.kind === 'user' ||
      (right.kind !== 'user' && left.responsibleUserId === right.responsibleUserId))
  );
}

/** True only when the Goal Coordinator dispatched the Turn for a responsible person. */
function isGoalCoordinatorTrigger(actor: ActorRef): boolean {
  return (
    actor.kind === 'agent' &&
    actor.id === GOAL_COORDINATOR_AGENT_ID &&
    actor.responsibleUserId !== null
  );
}

/** Builds the off-Main authority snapshot selector needed to evaluate one scheduler admission without Main SQLite reads. */
export function selectorForSchedulerAdmission(
  admission: Pick<
    SchedulerAdmissionAuthorityRecord,
    'workspaceId' | 'triggerActor' | 'serverAdminTokenId' | 'credentialRef'
  >
): WorkspaceMembershipQuerySelector {
  const userId = responsibleUserIdForActor(admission.triggerActor);
  const extraTokenIds: string[] = [];
  let actor: WorkspaceAuthorityActorInput | undefined;
  if (admission.credentialRef?.kind === 'token') {
    extraTokenIds.push(admission.credentialRef.id);
    if (userId) {
      actor = { kind: 'token', userId, tokenId: admission.credentialRef.id };
    }
  } else if (admission.credentialRef?.kind === 'session' && userId) {
    if (admission.serverAdminTokenId) extraTokenIds.push(admission.serverAdminTokenId);
    actor = {
      kind: 'session',
      userId,
      sessionId: admission.credentialRef.id,
      ...(admission.serverAdminTokenId ? { adminTokenId: admission.serverAdminTokenId } : {}),
    };
  } else if (admission.serverAdminTokenId && userId) {
    extraTokenIds.push(admission.serverAdminTokenId);
    actor = { kind: 'token', userId, tokenId: admission.serverAdminTokenId };
  }
  return {
    mode: 'workspace',
    workspaceId: admission.workspaceId,
    memberUserIds: userId ? [userId] : [],
    ...(actor ? { actor } : {}),
    ...(userId ? { extraUserIds: [userId] } : {}),
    ...(extraTokenIds.length > 0 ? { extraTokenIds } : {}),
  };
}

/**
 * Each dispatch or recovery check owns a fresh off-Main Worker snapshot for the original responsible
 * user and credential. It gives the decision that allows the launch, or null.
 */
export function withSchedulerLaunchAuthority<T>(
  owner: AuthorityDataRoot,
  entry: Pick<
    SchedulerAdmissionAuthorityRecord,
    'workspaceId' | 'triggerActor' | 'serverAdminTokenId' | 'credentialRef'
  >,
  run: (allowed: PolicyDecision | null) => T | Promise<T>
): Promise<T> {
  return withWorkerWorkspaceMembership(owner, selectorForSchedulerAdmission(entry), () => {
    const turnAuthority = currentSchedulerAdmissionWorkspaceAuthority(
      owner,
      entry,
      'turn.run',
      true,
      { dependencyFailure: 'throw' }
    );
    if (!turnAuthority) return run(null);
    let decision: PolicyDecision | undefined;
    const authority = currentSchedulerAdmissionWorkspaceAuthority(
      owner,
      entry,
      'runtime.launch',
      true,
      {
        dependencyFailure: 'throw',
        onEvaluation: (evaluation) => {
          decision = evaluation.decision;
        },
      }
    );
    return run((authority && decision) ?? null);
  });
}

/** Resolves the initiating credential actor of one scheduler admission from the loaded authority snapshot. */
function resolveSchedulerRequestActor(
  owner: AuthorityDataRoot,
  admission: Pick<
    SchedulerAdmissionAuthorityRecord,
    'triggerActor' | 'serverAdminTokenId' | 'credentialRef'
  >
): { readonly valid: true; readonly requestActor?: Actor } | { readonly valid: false } {
  if (admission.credentialRef) {
    const userId = responsibleUserIdForActor(admission.triggerActor);
    if (!userId) return { valid: false };
    if (admission.credentialRef.kind === 'token') {
      const token = readTokenFromAuthoritySnapshot(owner, admission.credentialRef.id);
      const principal =
        token?.scope === 'server-admin' && admission.triggerActor.kind === 'user'
          ? { kind: 'user' as const, id: token.ownerUserId }
          : token
            ? accessTokenActor(token)
            : null;
      if (
        !token ||
        token.ownerUserId !== userId ||
        !principal ||
        (!isGoalCoordinatorTrigger(admission.triggerActor) &&
          !sameActorRef(principal, admission.triggerActor))
      )
        return { valid: false };
      return {
        valid: true,
        requestActor: {
          kind: 'token',
          userId,
          tokenId: token.tokenId,
          tokenScope: token.scope,
          tokenWorkspaceIds: token.workspaceIds,
        },
      };
    }
    if (admission.triggerActor.kind !== 'user' && !isGoalCoordinatorTrigger(admission.triggerActor))
      return { valid: false };
    return {
      valid: true,
      requestActor: {
        kind: 'session',
        userId,
        sessionId: admission.credentialRef.id,
        ...(admission.serverAdminTokenId ? { adminTokenId: admission.serverAdminTokenId } : {}),
      },
    };
  }
  if (admission.triggerActor.kind === 'integration') return { valid: false };
  if (admission.serverAdminTokenId === null) return { valid: true };
  const adminUserId = responsibleUserIdForActor(admission.triggerActor);
  if (
    admission.serverAdminTokenId.length === 0 ||
    !adminUserId ||
    (admission.triggerActor.kind !== 'user' && !isGoalCoordinatorTrigger(admission.triggerActor))
  ) {
    return { valid: false };
  }
  return {
    valid: true,
    requestActor: {
      kind: 'token',
      tokenId: admission.serverAdminTokenId,
      tokenScope: 'server-admin',
      userId: adminUserId,
    },
  };
}

/**
 * Returns the person behind one scheduler admission and every issuer of its initiating Token,
 * strictly from the loaded Core authority snapshot.
 */
export function peopleBehindSchedulerAdmission(
  owner: AuthorityDataRoot,
  admission: Pick<
    SchedulerAdmissionAuthorityRecord,
    'triggerActor' | 'serverAdminTokenId' | 'credentialRef'
  >
): readonly string[] {
  const resolved = resolveSchedulerRequestActor(owner, admission);
  if (!resolved.valid) return [];
  if (resolved.requestActor) return peopleBehind(owner, resolved.requestActor);
  const userId = responsibleUserIdForActor(admission.triggerActor);
  return userId ? [userId] : [];
}

/**
 * Rechecks one durable admission's exact initiating credential before a scheduler or Worker effect.
 * Reads the credential strictly from the loaded Core authority snapshot; never opens SQLite on Main.
 */
export function currentSchedulerAdmissionWorkspaceAuthority(
  owner: AuthorityDataRoot,
  admission: Pick<
    SchedulerAdmissionAuthorityRecord,
    'workspaceId' | 'triggerActor' | 'serverAdminTokenId' | 'credentialRef'
  >,
  operation: string,
  effectAuthority: boolean,
  options?: WorkspaceAuthorityOptions
): WorkspaceAuthority | null {
  const workerOptions: WorkspaceAuthorityOptions | undefined =
    options?.policy?.subject.credentialKind === 'worker-package'
      ? { ...options, workerAdmission: { triggerActor: admission.triggerActor } }
      : options;
  const resolved = resolveSchedulerRequestActor(owner, admission);
  if (!resolved.valid) return null;
  return currentWorkspaceAuthority(
    owner,
    admission.workspaceId,
    admission.triggerActor,
    operation,
    effectAuthority,
    resolved.requestActor,
    workerOptions
  );
}

/** The verified initiating credential of a Turn, or none when no live caller credential exists. */
export type TurnDecisionCredential =
  | { readonly kind: 'token'; readonly tokenId: string; readonly scope: OpenKitAccessTokenScope }
  | { readonly kind: 'session'; readonly sessionId: string; readonly adminTokenId: string | null }
  | { readonly kind: 'local' }
  | { readonly kind: 'none' };

/** Who decides for a Turn from the loaded authority snapshot; never says what is allowed. */
export interface TurnDecisionSubject {
  readonly responsibleHumanId: string;
  readonly agentId: string;
  readonly credential: TurnDecisionCredential;
  readonly subject: z.infer<typeof PolicySubjectV1Schema>;
  readonly restrictingPrincipals: readonly z.infer<typeof PolicyPrincipalV1Schema>[];
}

/** Required explicit inputs for `turnDecisionSubject` so callers cannot omit Goal or Agent checks. */
export interface TurnDecisionSubjectOptions {
  /** Whether the Turn runs under a Goal's standing delegation (`onBehalfOf: null`) rather than directly for a person. */
  readonly goalTask: boolean;
  /** Checks whether the Agent is still current in the loaded runtime configuration. */
  readonly isAgentCurrent: (agentId: string) => boolean;
  readonly now?: Date;
}

/**
 * Resolves the person, Agent, initiating credential, and canonical Policy subject of one Turn strictly
 * from the loaded authority snapshot, or returns null when any of them is missing or no longer valid.
 * Throws typed 503 when the authority snapshot or a queried fact is absent; never evaluates what is allowed.
 */
export function turnDecisionSubject(
  owner: AuthorityDataRoot,
  admission: Pick<
    SchedulerAdmissionAuthorityRecord,
    'workspaceId' | 'threadId' | 'turnId' | 'triggerActor' | 'serverAdminTokenId' | 'credentialRef'
  >,
  agentId: string,
  options: TurnDecisionSubjectOptions
): TurnDecisionSubject | null {
  assertAuthoritySnapshotLoaded(owner);
  const userId = responsibleUserIdForActor(admission.triggerActor);
  if (!userId) return null;
  if (!isCanonicalUserActive(owner, userId)) return null;
  if (!AgentIdSchema.safeParse(agentId).success || !options.isAgentCurrent(agentId)) return null;
  const resolved = resolveSchedulerRequestActor(owner, admission);
  if (!resolved.valid) return null;
  const now = options.now ?? new Date();
  let credential: TurnDecisionCredential;
  if (resolved.requestActor?.kind === 'token') {
    if (
      !resolved.requestActor.tokenId ||
      !resolved.requestActor.tokenScope ||
      !isUsablePresentedCredential(owner, resolved.requestActor, now)
    )
      return null;
    credential = {
      kind: 'token',
      tokenId: resolved.requestActor.tokenId,
      scope: resolved.requestActor.tokenScope,
    };
  } else if (resolved.requestActor?.kind === 'session') {
    if (
      !resolved.requestActor.sessionId ||
      !isUsablePresentedCredential(owner, resolved.requestActor, now)
    )
      return null;
    if (
      resolved.requestActor.adminTokenId !== undefined &&
      !isUsablePresentedCredential(
        owner,
        {
          kind: 'token',
          userId,
          tokenId: resolved.requestActor.adminTokenId,
          tokenScope: 'server-admin',
        },
        now
      )
    )
      return null;
    credential = {
      kind: 'session',
      sessionId: resolved.requestActor.sessionId,
      adminTokenId: resolved.requestActor.adminTokenId ?? null,
    };
  } else {
    const userKind = readCanonicalUserKind(owner, userId);
    credential =
      (admission.triggerActor.kind === 'user' ||
        isGoalCoordinatorTrigger(admission.triggerActor)) &&
      userKind === 'local'
        ? { kind: 'local' }
        : { kind: 'none' };
  }
  const subject = PolicySubjectV1Schema.parse({
    principal: { kind: 'agent', id: agentId },
    actor: { kind: 'agent', id: agentId, responsibleUserId: userId },
    process: {
      workspaceId: admission.workspaceId,
      threadId: admission.threadId,
      turnId: admission.turnId,
    },
    onBehalfOf: options.goalTask ? null : userId,
    credentialKind: 'worker-package',
    responsibleHumanId: userId,
  });
  const restrictingPrincipals: readonly z.infer<typeof PolicyPrincipalV1Schema>[] =
    peopleBehindSchedulerAdmission(owner, admission).map((id) => ({ kind: 'human' as const, id }));
  return {
    responsibleHumanId: userId,
    agentId,
    credential,
    subject,
    restrictingPrincipals,
  };
}

/**
 * Rechecks current authority for a Worker entry from an off-Main loaded scheduler admission record
 * and the loaded Core/Workspace authority snapshot. Performs zero synchronous SQLite reads.
 */
export function currentWorkerLineageWorkspaceAuthority(
  owner: AuthorityDataRoot,
  admission: SchedulerAdmissionAuthorityRecord | null,
  triggerActor: ActorRef,
  operation: string,
  effectAuthority: boolean,
  options?: WorkspaceAuthorityOptions
): WorkspaceAuthority | null {
  if (!admission || !sameActorRef(admission.triggerActor, triggerActor)) {
    return null;
  }
  const responsibleHumanId = responsibleUserIdForActor(admission.triggerActor);
  if (!responsibleHumanId) return null;
  return currentSchedulerAdmissionWorkspaceAuthority(
    owner,
    admission,
    operation,
    effectAuthority,
    options?.policy
      ? {
          ...options,
          policy: {
            ...options.policy,
            subject: {
              ...options.policy.subject,
              responsibleHumanId,
              process: {
                workspaceId: admission.workspaceId,
                threadId: admission.threadId,
                turnId: admission.turnId,
              },
            },
          },
        }
      : options
  );
}
