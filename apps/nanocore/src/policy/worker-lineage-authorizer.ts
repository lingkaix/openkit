import { type ActorRef, responsibleUserIdForActor } from '@openkit/protocol';
import { accessTokenActor } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import {
  type AuthorityDataRoot,
  currentWorkspaceAuthority,
  readTokenFromAuthoritySnapshot,
  type ThreadAudienceStorePort,
  type WorkspaceAuthority,
  type WorkspaceAuthorityOptions,
} from '../auth/operation-authorizer.js';
import { canDiscloseThreadToAudience, isThreadIdVisible } from '../auth/thread-visibility.js';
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

/** Each dispatch or recovery check owns a fresh off-Main Worker snapshot for the original responsible user and credential. */
export function withSchedulerLaunchAuthority<T>(
  owner: AuthorityDataRoot,
  entry: Pick<
    SchedulerAdmissionAuthorityRecord,
    'workspaceId' | 'triggerActor' | 'serverAdminTokenId' | 'credentialRef'
  >,
  run: (authorized: boolean) => T | Promise<T>
): Promise<T> {
  return withWorkerWorkspaceMembership(owner, selectorForSchedulerAdmission(entry), () =>
    run(
      currentSchedulerAdmissionWorkspaceAuthority(owner, entry, 'runtime.launch', true, {
        dependencyFailure: 'throw',
      }) !== null
    )
  );
}

/**
 * Projects the exact credential presented at Turn admission for live Knowledge checks.
 * A Web session records its selected administrator credential separately. An integration
 * must match the presenting credential and its original responsible User.
 */
export function admittedServerKnowledgeActor(
  admission: Pick<
    SchedulerAdmissionAuthorityRecord,
    'triggerActor' | 'credentialRef' | 'serverAdminTokenId'
  > | null,
  triggerActor: ActorRef
): Actor | undefined {
  if (!admission?.serverAdminTokenId || !sameActorRef(admission.triggerActor, triggerActor))
    return undefined;
  const { credentialRef, serverAdminTokenId } = admission;
  if (credentialRef?.kind === 'token' && credentialRef.id !== serverAdminTokenId) return undefined;
  if (
    triggerActor.kind !== 'user' &&
    !(
      triggerActor.kind === 'integration' &&
      credentialRef?.kind === 'token' &&
      triggerActor.id === serverAdminTokenId
    )
  )
    return undefined;
  const userId = responsibleUserIdForActor(triggerActor);
  if (!userId) return undefined;
  return { kind: 'token', tokenScope: 'server-admin', tokenId: serverAdminTokenId, userId };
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
  if (admission.credentialRef) {
    const userId = responsibleUserIdForActor(admission.triggerActor);
    if (!userId) return null;
    let requestActor: Actor;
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
        !sameActorRef(principal, admission.triggerActor)
      )
        return null;
      requestActor = {
        kind: 'token',
        userId,
        tokenId: token.tokenId,
        tokenScope: token.scope,
        tokenWorkspaceIds: token.workspaceIds,
      };
    } else {
      if (admission.triggerActor.kind !== 'user') return null;
      requestActor = {
        kind: 'session',
        userId,
        sessionId: admission.credentialRef.id,
        ...(admission.serverAdminTokenId ? { adminTokenId: admission.serverAdminTokenId } : {}),
      };
    }
    return currentWorkspaceAuthority(
      owner,
      admission.workspaceId,
      admission.triggerActor,
      operation,
      effectAuthority,
      requestActor,
      workerOptions
    );
  }
  if (admission.triggerActor.kind === 'integration') return null;
  if (admission.serverAdminTokenId === null) {
    return currentWorkspaceAuthority(
      owner,
      admission.workspaceId,
      admission.triggerActor,
      operation,
      effectAuthority,
      undefined,
      workerOptions
    );
  }
  if (admission.serverAdminTokenId.length === 0 || admission.triggerActor.kind !== 'user') {
    return null;
  }
  const requestActor: Actor = {
    kind: 'token',
    tokenId: admission.serverAdminTokenId,
    tokenScope: 'server-admin',
    userId: admission.triggerActor.id,
  };
  return currentWorkspaceAuthority(
    owner,
    admission.workspaceId,
    admission.triggerActor,
    operation,
    effectAuthority,
    requestActor,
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

/**
 * Rechecks a product Turn's pre-loaded off-Main admission before its Worker lease is created.
 * Performs zero synchronous SQLite reads.
 */
export function currentScheduledTurnWorkspaceAuthority(
  owner: AuthorityDataRoot,
  admission: SchedulerAdmissionAuthorityRecord | null,
  triggerActor: ActorRef,
  operation: string,
  effectAuthority: boolean
): WorkspaceAuthority | null {
  if (!admission || !sameActorRef(admission.triggerActor, triggerActor)) {
    return null;
  }
  return currentSchedulerAdmissionWorkspaceAuthority(owner, admission, operation, effectAuthority);
}

/** A polling Worker can create a Workspace-visible child only while its original audience and lease still permit it. */
export function canPublishScheduledEvent(
  owner: AuthorityDataRoot,
  store: ThreadAudienceStorePort,
  admission: SchedulerAdmissionAuthorityRecord | null,
  triggerActor: ActorRef
): boolean {
  if (!admission) return false;
  const thread = store.getThread(admission.workspaceId, admission.threadId);
  return (
    triggerActor.kind === 'automation' &&
    !!triggerActor.responsibleUserId &&
    thread.visibility === 'workspace' &&
    canDiscloseThreadToAudience(store, thread, null) &&
    isThreadIdVisible(
      store,
      admission.workspaceId,
      admission.threadId,
      triggerActor.responsibleUserId
    ) &&
    !!currentWorkerLineageWorkspaceAuthority(owner, admission, triggerActor, 'turn.run', true) &&
    !!currentWorkerLineageWorkspaceAuthority(owner, admission, triggerActor, 'runtime.launch', true)
  );
}
