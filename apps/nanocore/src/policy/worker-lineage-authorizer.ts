import type { PolicyDecision } from '@openkit/policy-kernel';
import { type ActorRef, responsibleUserIdForActor } from '@openkit/protocol';
import { accessTokenActor } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import {
  type AuthorityDataRoot,
  currentWorkspaceAuthority,
  peopleBehind,
  readTokenFromAuthoritySnapshot,
  type WorkspaceAuthority,
  type WorkspaceAuthorityOptions,
} from '../auth/operation-authorizer.js';
import type { WorkspaceAuthorityActorInput } from '../auth/workspace-membership-context.js';
import {
  type WorkspaceMembershipQuerySelector,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';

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
        (admission.triggerActor.kind !== 'agent' &&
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
    if (admission.triggerActor.kind !== 'user' && admission.triggerActor.kind !== 'agent')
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
    (admission.triggerActor.kind !== 'user' && admission.triggerActor.kind !== 'agent')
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
              principal: { kind: 'human', id: responsibleHumanId },
              onBehalfOf: null,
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
