import { parseWorkspacePolicyDocument } from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type ActorRef,
  ApiErrorSchema,
  PROTOCOL_VERSION,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import type {
  OpenKitAccessTokenScope,
  WorkspaceInvitation,
  WorkspaceMember,
} from '@openkit/protocol/retained';
import { HTTPException } from 'hono/http-exception';
import {
  type CurrentDeploymentAdminAuthority,
  DeploymentAdminRequiredError,
  type OpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import {
  listLoadedWorkspaceMembershipSnapshots,
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  resolveWorkspaceAuthoritySnapshot,
  resolveWorkspaceMembershipSnapshot,
  type WorkspaceAuthorityCoreSnapshot,
  type WorkspaceAuthorityRegistryFact,
} from '../auth/workspace-membership-context.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { GOAL_COORDINATOR_AGENT_ID } from '../history/core-run-turns.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import type { CoreDb } from '../storage/db.js';
import {
  isPolicyAdmissionUnavailable,
  readAdmittedServerPolicy,
  resolveAdmittedPolicySnapshot,
} from './admitted-document.js';
import {
  type AuthorityEvaluationTarget,
  type AuthorityFactReader,
  evaluateWithClientAuthority,
  isCredentialUsable,
  isDeploymentAdministrator,
  isServerPolicyAuthorEligible,
  permitsCredentialCeilings,
  permitsEntry,
  readAccessTokenActor,
  readClientAuthorityInputs,
  readProductAuthInput,
  readTokenLineage,
  refusedEntryClass,
  requireDeploymentAdmin,
} from './authority-evaluator.js';
import {
  credentialLimits,
  credentialPresets,
  filterPolicyByAuthorAuthority,
  type PublicOperationAccess,
} from './default-policy.js';
import { evaluatePolicyKernel, type ProductPolicyInput } from './workspace-access.js';

/** Narrow owner accepted by every serving authorization helper: decisions use only the loaded authority snapshot. */
export type AuthorityDataRoot = Pick<CoreDb, 'dataRoot'>;

/** Canonical target of the existing product-authorization entry, also used by credential adapters. */
export { credentialLimits } from './default-policy.js';
export type { ProductAccessTarget } from './workspace-access.js';
export {
  type CurrentDeploymentAdminAuthority,
  DeploymentAdminRequiredError,
  permitsEntry,
  refusedEntryClass,
};

/** Current eligibility cause; ownership remains a separate registry identity. */
export type WorkspaceAuthority = 'member' | 'administrator';

/** Actual Kernel evaluation and current non-secret authority facts for one Workspace effect. */
export interface WorkspaceAuthorityEvaluation {
  /** Decision returned by the existing Policy adapter, before authority effect mapping. */
  readonly decision: PolicyDecision;
  /** Exact admitted Server Policy revision evaluated with `decision`, when loaded. */
  readonly policyRevision?: string | undefined;
  /** Whether Token issuer lineage participated in this authorization evaluation. */
  readonly hasIssuerLineage?: boolean | undefined;
  /** Current canonical facts supplied only when evaluation capture is requested. */
  readonly facts: {
    readonly workspaceId: string;
    readonly operation: string;
    readonly responsibleUserId: string;
    readonly relation: WorkspaceAuthority;
    readonly presentedTokenId: string | null;
    readonly membershipRevision: number | null;
    readonly presentedTokenState: Pick<
      OpenKitAccessTokenRecord,
      | 'tokenId'
      | 'ownerUserId'
      | 'scope'
      | 'workspaceIds'
      | 'status'
      | 'expiresAt'
      | 'revokedAt'
      | 'predecessorTokenId'
      | 'rotatedGraceExpiresAt'
    > | null;
  };
}

/** Opt-in failure handling and actual evaluation capture for governed Workspace effects. */
export interface WorkspaceAuthorityOptions {
  /** Evaluates a retained human Policy or invitation author without manufacturing request credentials. */
  readonly retainedPolicyAuthor?: boolean;
  /** Actual caller-owned mutation posture; effect paths default to mutating and reads opt out explicitly. */
  readonly mutating?: boolean;
  /** Propagates resolver and callback failures; omission keeps the existing transient refusal. */
  readonly dependencyFailure?: 'throw';
  /** Admitted human Policy on these exact presented native facts, never another Subject. */
  readonly policy?: Extract<
    Parameters<typeof evaluatePolicyKernel>[0],
    { readonly facts: unknown }
  >['policy'];
  /** Verified scheduler admission passed by the worker-lineage authorizer when evaluating worker-package policy. */
  readonly workerAdmission?: { readonly triggerActor: ActorRef } | null | undefined;
  /** Vault delivery allowances (#604), applied to the requester and every actual issuer. */
  readonly delegatedRefresh?: ProductPolicyInput['delegatedRefresh'];
  /** Receives a real Kernel result and safe current facts; missing eligibility emits no event. */
  readonly onEvaluation?: (event: WorkspaceAuthorityEvaluation) => void;
}

/** One successful single-Workspace policy result. */
interface AuthorizedWorkspace {
  readonly isOwner: boolean;
  readonly workspaceId: string;
}

/** Typed fail-closed 503 thrown whenever the serving authority snapshot is absent or lacks a required fact. */
function authoritySnapshotUnavailable(): OperationError {
  return new OperationError(
    'authority_snapshot_unavailable',
    'Operation authority snapshot is unavailable.',
    503
  );
}

/** Whether a decision failed because its facts were not loaded, and not because they deny it. */
export function isAuthoritySnapshotUnavailable(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'authority_snapshot_unavailable';
}

function currentServerPolicy(
  owner: AuthorityDataRoot,
  now: Date,
  ignoreServerRestrictions = false
): ProductPolicyInput['serverPolicy'] | undefined {
  if (ignoreServerRestrictions) return undefined;
  const document = readAdmittedServerPolicy(owner);
  if (!document) return undefined;
  return { document, now: now.getTime() };
}

function requireAuthoritySnapshot(owner: AuthorityDataRoot): WorkspaceAuthorityCoreSnapshot {
  const authority = resolveWorkspaceAuthoritySnapshot(owner.dataRoot);
  if (!authority) throw authoritySnapshotUnavailable();
  return authority;
}

function isUserActiveFromAuthority(
  authority: WorkspaceAuthorityCoreSnapshot,
  userId: string
): boolean {
  if (!Object.hasOwn(authority.users, userId)) throw authoritySnapshotUnavailable();
  return authority.users[userId]!.active;
}

function readTokenFromAuthority(
  authority: WorkspaceAuthorityCoreSnapshot,
  tokenId: string
): OpenKitAccessTokenRecord | null {
  if (Object.hasOwn(authority.tokensById, tokenId)) return authority.tokensById[tokenId]!;
  if (
    (authority.actor?.kind === 'token' && authority.actor.tokenId === tokenId) ||
    authority.queriedTokenIds?.includes(tokenId)
  )
    return null;
  throw authoritySnapshotUnavailable();
}

function readPresentedAuthSession(
  authority: WorkspaceAuthorityCoreSnapshot,
  sessionId: string
): { readonly userId: string; readonly expiresAt: number } | undefined {
  if (
    authority.actor?.kind === 'session' &&
    authority.actor.sessionId === sessionId &&
    authority.presentedSession !== undefined
  )
    return authority.presentedSession ?? undefined;
  throw authoritySnapshotUnavailable();
}

function workspaceRegistryRowFromAuthority(
  authority: WorkspaceAuthorityCoreSnapshot,
  workspaceId: string
): WorkspaceAuthorityRegistryFact | null {
  if (
    !authority.workspacesComplete ||
    (authority.mode !== 'all' && authority.targetWorkspaceId !== workspaceId)
  )
    throw authoritySnapshotUnavailable();
  return authority.workspaces[workspaceId] ?? null;
}

function isActiveRegisteredWorkspace(
  authority: WorkspaceAuthorityCoreSnapshot,
  workspaceId: string
): boolean {
  const row = workspaceRegistryRowFromAuthority(authority, workspaceId);
  return Boolean(row && row.status === 'active' && row.lifecycleState !== 'deleted');
}

function resolveMembershipRelationFromAuthority(
  owner: AuthorityDataRoot,
  authority: WorkspaceAuthorityCoreSnapshot,
  workspaceId: string,
  userId: string
): 'owner' | 'member' | null {
  if (!isUserActiveFromAuthority(authority, userId)) return null;
  const row = workspaceRegistryRowFromAuthority(authority, workspaceId);
  if (
    !row ||
    row.status !== 'active' ||
    row.lifecycleState === 'deleted' ||
    row.lifecycleState === 'restoring' ||
    row.generation === null
  )
    return null;
  const snapshot = resolveWorkspaceMembershipSnapshot(owner.dataRoot, workspaceId, row.generation);
  if (!snapshot) {
    if (authority.mode === 'workspace' && row.lifecycleState === 'active')
      throw authoritySnapshotUnavailable();
    return null;
  }
  const member = snapshot.members.find((entry) => entry.user_id === userId);
  const ownerMember = snapshot.members.find((entry) => entry.user_id === row.ownerUserId);
  if (member?.status !== 'active' || ownerMember?.status !== 'active') return null;
  return row.ownerUserId === userId ? 'owner' : 'member';
}

function getWorkspaceMemberFromAuthority(
  owner: AuthorityDataRoot,
  authority: WorkspaceAuthorityCoreSnapshot,
  workspaceId: string,
  userId: string
): WorkspaceMember | null {
  const row = workspaceRegistryRowFromAuthority(authority, workspaceId);
  if (
    !row ||
    row.lifecycleState === 'deleted' ||
    row.lifecycleState === 'restoring' ||
    row.generation === null
  )
    return null;
  const snapshot = resolveWorkspaceMembershipSnapshot(owner.dataRoot, workspaceId, row.generation);
  if (!snapshot) return null;
  const member = snapshot.members.find((entry) => entry.user_id === userId);
  return member ? projectWorkspaceMemberRow(member, row.ownerUserId) : null;
}

function getWorkspaceInvitationFromAuthority(
  owner: AuthorityDataRoot,
  invitationId: string,
  now: Date
): WorkspaceInvitation | null {
  for (const snapshot of listLoadedWorkspaceMembershipSnapshots(owner.dataRoot)) {
    const found = snapshot.invitations.find((inv) => inv.invitation_id === invitationId);
    if (found) return projectWorkspaceInvitationRow(found, now);
  }
  return null;
}

/** Main-thread snapshot adapter for `AuthorityFactReader`; throws 503 on any unloaded fact. */
function snapshotAuthorityReader(
  owner: AuthorityDataRoot,
  authority = requireAuthoritySnapshot(owner)
): AuthorityFactReader {
  return {
    isUserActive: (userId) => isUserActiveFromAuthority(authority, userId),
    readUserKind: (userId) => {
      if (!Object.hasOwn(authority.users, userId)) throw authoritySnapshotUnavailable();
      return authority.users[userId]!.kind;
    },
    readOwnedServerAdminTokens: (userId) => {
      const user = Object.hasOwn(authority.users, userId) ? authority.users[userId] : undefined;
      if (
        !user ||
        user.defaultServerAdminTokenUnsupported ||
        user.ownedServerAdminTokens === undefined
      )
        throw authoritySnapshotUnavailable();
      return {
        active: user.active,
        tokens: user.ownedServerAdminTokens,
        defaultTokenId: () => user.defaultServerAdminTokenId ?? null,
      };
    },
    readToken: (tokenId) => readTokenFromAuthority(authority, tokenId),
    readLineageToken: (tokenId) => authority.tokensById[tokenId] ?? null,
    assertLineageRoot: (tokenId) => {
      if (!Object.hasOwn(authority.tokensById, tokenId)) throw authoritySnapshotUnavailable();
    },
    readSession: (sessionId) => readPresentedAuthSession(authority, sessionId),
    readWorkspaceTarget: (workspaceId, actorUserId, deletionAccess) => ({
      kind: 'workspace',
      workspaceId,
      active: isActiveRegisteredWorkspace(authority, workspaceId),
      membership: resolveMembershipRelationFromAuthority(
        owner,
        authority,
        workspaceId,
        actorUserId
      ),
      ...(deletionAccess
        ? {
            deletionAccess: (() => {
              const row = workspaceRegistryRowFromAuthority(authority, workspaceId);
              const pending = row?.status === 'deleting' && row.lifecycleState === 'archived';
              const terminal = row?.lifecycleState === 'deleted';
              const drainingDelete =
                row?.status === 'deleting' &&
                row.lifecycleState === 'archiving' &&
                row.deleteAfter === 1;
              return {
                eligible:
                  !!row &&
                  (pending || terminal || drainingDelete) &&
                  isUserActiveFromAuthority(authority, row.ownerUserId),
                owner: row?.ownerUserId === actorUserId,
                pending,
              };
            })(),
          }
        : {}),
    }),
    readInvitationInvitee: (invitationId, now) =>
      getWorkspaceInvitationFromAuthority(owner, invitationId, now)?.inviteeUserId ?? null,
  };
}

/** Reads one access token strictly from the loaded Core authority snapshot; throws 503 if absent from the snapshot. */
export function readTokenFromAuthoritySnapshot(
  owner: AuthorityDataRoot,
  tokenId: string
): OpenKitAccessTokenRecord | null {
  return readTokenFromAuthority(requireAuthoritySnapshot(owner), tokenId);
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

/** Evaluates an additional Workspace through the same actor and policy intersection as a guarded request. */
export function isWorkspaceOperationAuthorized(
  owner: AuthorityDataRoot,
  actor: Actor,
  workspaceId: string,
  access: PublicOperationAccess & { readonly ignoreServerRestrictions?: boolean }
): boolean {
  return authorizeWorkspace(owner, actor, workspaceId, access) !== null;
}

/** Evaluates current retained-human Server authority; it cannot supply a live caller credential. */
export function isCurrentServerPolicyAuthor(
  owner: AuthorityDataRoot,
  humanId: string,
  now = Date.now()
): boolean {
  if (!Number.isFinite(now)) return false;
  const reader = snapshotAuthorityReader(owner);
  return (
    evaluatePolicyKernel({
      facts: {
        userId: humanId,
        activeUser: reader.isUserActive(humanId),
        administrator: isServerPolicyAuthorEligible(reader, humanId, new Date(now)),
        credential: {
          kind: 'retained-author',
          current: true,
          workspaceBound: true,
          readOnly: false,
        },
      },
      target: { kind: 'server' },
      operation: 'workspace.configure',
      mutating: true,
    }).effect === 'allow'
  );
}

/**
 * Reads a Workspace resource Policy under the single author-authority rule (A-POL-93): restrictions
 * stay in force after their author loses authority, permissions of authors without current authority
 * have no effect, and unreadable authority stays an error.
 */
export function readCurrentWorkspacePolicy(input: {
  readonly coreDb: AuthorityDataRoot;
  readonly workspaceId: string;
  readonly policy: unknown;
}) {
  const document = parseWorkspacePolicyDocument(input.workspaceId, input.policy);
  return filterPolicyByAuthorAuthority(
    document,
    (authorId) =>
      currentWorkspaceAuthority(
        input.coreDb,
        input.workspaceId,
        { kind: 'user', id: authorId },
        'workspace.configure',
        true,
        undefined,
        { retainedPolicyAuthor: true, dependencyFailure: 'throw' }
      ) !== null
  );
}

/** Composes current Workspace authority from one actor, active membership, policy operation, and caller-owned effect authority. */
export function currentWorkspaceAuthority(
  owner: AuthorityDataRoot,
  workspaceId: string,
  actor: ActorRef,
  operation: string,
  effectAuthority: boolean,
  requestActor?: Actor,
  options?: WorkspaceAuthorityOptions
): WorkspaceAuthority | null {
  try {
    if (!effectAuthority) return null;
    const authority = requireAuthoritySnapshot(owner);
    const reader = snapshotAuthorityReader(owner, authority);
    const presentedActor = requestActor;
    if (requestActor?.kind === 'session' && requestActor.adminTokenId !== undefined)
      requestActor = {
        kind: 'token',
        userId: requestActor.userId,
        tokenId: requestActor.adminTokenId,
        tokenScope: 'server-admin',
      };
    const responsibleUserId = responsibleUserIdForActor(actor);
    if (!responsibleUserId || (requestActor && requestActor.userId !== responsibleUserId))
      return null;
    const policySubject = options?.policy?.subject;
    const nativeProcess =
      policySubject?.credentialKind === 'worker-package' ? policySubject.process : null;
    const nativeAdmission = nativeProcess ? (options?.workerAdmission ?? null) : null;
    const nativeWorkerPolicy = !!(
      nativeAdmission &&
      nativeProcess &&
      policySubject &&
      nativeProcess.workspaceId === workspaceId &&
      sameActorRef(nativeAdmission.triggerActor, actor) &&
      policySubject.principal.kind === 'agent' &&
      policySubject.actor.kind === 'agent' &&
      policySubject.actor.id === policySubject.principal.id &&
      policySubject.actor.responsibleUserId === responsibleUserId &&
      policySubject.responsibleHumanId === responsibleUserId &&
      (policySubject.onBehalfOf === responsibleUserId || policySubject.onBehalfOf === null)
    );
    if (
      options?.policy &&
      !nativeWorkerPolicy &&
      (!presentedActor ||
        actor.kind !== 'user' ||
        options.policy.subject.principal.kind !== 'human' ||
        options.policy.subject.principal.id !== presentedActor.userId ||
        options.policy.subject.actor.kind !== 'user' ||
        options.policy.subject.actor.id !== presentedActor.userId ||
        options.policy.subject.responsibleHumanId !== presentedActor.userId ||
        options.policy.subject.credentialKind !== presentedActor.kind ||
        options.policy.subject.onBehalfOf !== null ||
        options.policy.subject.process !== null)
    )
      return null;
    const isGoalCoordinatorActor =
      actor.kind === 'agent' &&
      actor.id === GOAL_COORDINATOR_AGENT_ID &&
      actor.responsibleUserId === responsibleUserId;
    if (
      requestActor?.kind === 'token' &&
      requestActor.tokenScope === 'server-admin' &&
      actor.kind !== 'user' &&
      !isGoalCoordinatorActor &&
      !(
        presentedActor?.kind === 'token' &&
        actor.kind === 'integration' &&
        actor.id === presentedActor.tokenId
      )
    )
      return null;
    const now = new Date();
    const administrator = requestActor
      ? requestActor.kind === 'token' &&
        requestActor.tokenScope === 'server-admin' &&
        isDeploymentAdministrator(reader, requestActor, now)
      : !!(
          options?.retainedPolicyAuthor &&
          actor.kind === 'user' &&
          isServerPolicyAuthorEligible(reader, actor.id, now)
        );
    const membership = resolveMembershipRelationFromAuthority(
      owner,
      authority,
      workspaceId,
      responsibleUserId
    );
    const activeUser = reader.isUserActive(responsibleUserId);
    const activeWorkspace = isActiveRegisteredWorkspace(authority, workspaceId);
    const credentialCurrent =
      (!presentedActor || isCredentialUsable(reader, presentedActor, now)) &&
      (!requestActor || isCredentialUsable(reader, requestActor, now));
    const limits = requestActor
      ? credentialLimits(requestActor, workspaceId)
      : { workspaceBound: true, readOnly: false };
    const mutating = options?.mutating ?? true;
    const clientAuthority = requestActor
      ? readClientAuthorityInputs(
          reader,
          requestActor,
          { kind: 'workspace', workspaceId },
          operation,
          mutating,
          now
        )
      : null;
    const serverPolicy = currentServerPolicy(owner, now);
    const decision = evaluateWithClientAuthority(
      {
        facts: {
          userId: responsibleUserId,
          activeUser,
          administrator,
          credential: {
            kind: requestActor?.kind ?? 'retained-author',
            current: credentialCurrent,
            ...limits,
          },
        },
        target: { kind: 'workspace', workspaceId, active: activeWorkspace, membership },
        operation,
        mutating,
        ...(options?.policy ? { policy: options.policy } : {}),
      },
      clientAuthority,
      {
        ...(options?.delegatedRefresh ? { delegatedRefresh: options.delegatedRefresh } : {}),
        ...(serverPolicy ? { serverPolicy } : {}),
      }
    );
    if (
      !activeUser ||
      !activeWorkspace ||
      !credentialCurrent ||
      (!administrator && (!membership || !limits.workspaceBound))
    )
      return null;
    const relation: WorkspaceAuthority = administrator ? 'administrator' : 'member';
    if (options?.onEvaluation) {
      const member =
        relation === 'member'
          ? getWorkspaceMemberFromAuthority(owner, authority, workspaceId, responsibleUserId)
          : null;
      if (relation === 'member' && !member)
        throw new Error('Workspace authority evaluation lost its canonical membership facts.');
      const tokenId = requestActor?.kind === 'token' ? requestActor.tokenId : null;
      const token = tokenId ? readTokenFromAuthority(authority, tokenId) : null;
      if (requestActor?.kind === 'token' && !token)
        throw new Error('Workspace authority evaluation lost its presented Token facts.');
      const serverPolicy = resolveAdmittedPolicySnapshot(owner.dataRoot)?.serverPolicy;
      const evaluatedPolicyRevision = serverPolicy?.invalidError
        ? undefined
        : serverPolicy?.revision;
      options.onEvaluation({
        decision,
        ...(evaluatedPolicyRevision !== undefined
          ? { policyRevision: evaluatedPolicyRevision }
          : {}),
        ...(clientAuthority?.issuerChain && clientAuthority.issuerChain.length > 0
          ? { hasIssuerLineage: true }
          : {}),
        facts: {
          workspaceId,
          operation,
          responsibleUserId,
          relation,
          presentedTokenId: token?.tokenId ?? null,
          membershipRevision: member?.revision ?? null,
          presentedTokenState: token
            ? {
                tokenId: token.tokenId,
                ownerUserId: token.ownerUserId,
                scope: token.scope,
                workspaceIds: [...token.workspaceIds],
                status: token.status,
                expiresAt: token.expiresAt,
                revokedAt: token.revokedAt,
                predecessorTokenId: token.predecessorTokenId,
                rotatedGraceExpiresAt: token.rotatedGraceExpiresAt,
              }
            : null,
        },
      });
    }
    return decision.effect === 'allow' ? relation : null;
  } catch (error) {
    if (
      options?.dependencyFailure === 'throw' ||
      isAuthoritySnapshotUnavailable(error) ||
      isPolicyAdmissionUnavailable(error)
    )
      throw error;
    return null;
  }
}

/** Reads current facts before the evaluator-only boundary; Server refusals retain their public causes. */
export function evaluateProductAuthorization(
  owner: AuthorityDataRoot | undefined,
  actor: Actor,
  target: AuthorityEvaluationTarget,
  operation: string,
  mutating = false,
  now = new Date(),
  context?: ProductPolicyInput['context']
): PolicyDecision {
  if (!owner && (actor.kind !== 'local' || target.kind !== 'server'))
    throw new HTTPException(503, { message: 'Operation authority storage is unavailable.' });
  const reader = owner ? snapshotAuthorityReader(owner) : null;
  const input: ProductPolicyInput = reader
    ? readProductAuthInput(reader, actor, target, operation, mutating, now)
    : {
        facts: {
          userId: actor.userId,
          activeUser: true,
          administrator: actor.kind === 'local',
          credential: {
            current: actor.kind === 'local',
            workspaceBound: false,
            readOnly: false,
            kind: actor.kind,
          },
        },
        target: {
          kind: 'server',
          family: target.kind === 'server' ? target.family : undefined,
        },
        operation,
        mutating,
      };
  const clientAuthority = reader
    ? readClientAuthorityInputs(reader, actor, target, operation, mutating, now)
    : null;
  const serverPolicy = owner ? currentServerPolicy(owner, now) : undefined;
  let decision: PolicyDecision;
  try {
    decision = evaluateWithClientAuthority(input, clientAuthority, {
      ...(context ? { context } : {}),
      ...(serverPolicy ? { serverPolicy } : {}),
    });
  } catch (error) {
    if (isPolicyAdmissionUnavailable(error) || isAuthoritySnapshotUnavailable(error)) throw error;
    if (target.kind !== 'server') throw error;
    throw new HTTPException(403, { res: workspaceAccessDenied(), cause: error });
  }
  if (target.kind === 'server' && decision.effect !== 'allow' && !input.facts.administrator)
    throw new DeploymentAdminRequiredError();
  return decision;
}

/** Requires the current administrator Kernel association; callers retain their dependency-error mapping. */
export function requireAdministratorOperation(
  owner: AuthorityDataRoot,
  actor: Actor | undefined,
  operation: string,
  now = new Date(),
  family?: string
): void {
  if (!actor) throw new DeploymentAdminRequiredError();
  if (
    evaluateProductAuthorization(owner, actor, { kind: 'server', family }, operation, false, now)
      .effect !== 'allow'
  )
    throw new DeploymentAdminRequiredError();
}

/** Evaluates an exact User-owned effect with the actual caller, retaining administrator eligibility. */
export function evaluateOwnedUserOperation(
  owner: AuthorityDataRoot,
  actor: Actor,
  ownerUserId: string,
  operation: string,
  mutating: boolean
): ReturnType<typeof evaluateProductAuthorization> {
  return evaluateProductAuthorization(
    owner,
    actor,
    actor.userId === ownerUserId ? { kind: 'user' } : { kind: 'user', userId: ownerUserId },
    operation,
    mutating
  );
}

/** Current canonical User admission is the primary Kernel result; dependency failures remain caller-owned. */
export function isCanonicalUserOperationAuthorized(
  owner: AuthorityDataRoot,
  actor: Actor,
  operation: string = 'api.call',
  mutating = false,
  ignoreServerRestrictions = false
): boolean {
  const reader = snapshotAuthorityReader(owner);
  const now = new Date();
  const input = readProductAuthInput(reader, actor, { kind: 'user' }, operation, mutating, now);
  const client = readClientAuthorityInputs(
    reader,
    actor,
    { kind: 'user' },
    operation,
    mutating,
    now
  );
  const serverPolicy = currentServerPolicy(owner, now, ignoreServerRestrictions);
  try {
    return (
      evaluateWithClientAuthority(input, client, serverPolicy ? { serverPolicy } : undefined)
        .effect === 'allow'
    );
  } catch (error) {
    if (isPolicyAdmissionUnavailable(error) || isAuthoritySnapshotUnavailable(error)) throw error;
    return false;
  }
}

/** Actual Kernel evaluation captured for one Server-scoped public Gateway authorization check. */
export interface PublicGatewayUserEvaluation {
  readonly effect: 'allow' | 'deny';
  /** Exact admitted Server Policy revision evaluated from the active snapshot, when valid. */
  readonly policyRevision?: string | undefined;
  /** Authoritative Kernel decisions evaluated for the caller and every Token issuer in lineage. */
  readonly decisions: readonly { readonly userId: string; readonly decision: PolicyDecision }[];
  /** Whether Token issuer lineage participated in this authorization evaluation. */
  readonly hasIssuerLineage: boolean;
  /** Deciding person when denied by the Policy Kernel. */
  readonly decidingUserId?: string | undefined;
}

/**
 * Evaluates public LLM Gateway calls without Workspace metadata against current caller/credential
 * usability and Server Policy restrictions on `llm.gateway.use` across the caller and every Token
 * issuer in lineage, without narrowing baseline access of unrestricted credentials.
 */
export function isPublicGatewayUserAuthorized(
  owner: AuthorityDataRoot,
  actor: Actor,
  options?: { readonly onEvaluation?: (event: PublicGatewayUserEvaluation) => void }
): boolean {
  const reader = snapshotAuthorityReader(owner);
  const now = new Date();
  if (!reader.isUserActive(actor.userId) || !isCredentialUsable(reader, actor, now)) return false;
  const serverPolicy = currentServerPolicy(owner, now);
  const snapshotServerPolicy = resolveAdmittedPolicySnapshot(owner.dataRoot)?.serverPolicy;
  const policyRevision =
    snapshotServerPolicy && !snapshotServerPolicy.invalidError
      ? snapshotServerPolicy.revision
      : undefined;
  const people = peopleBehind(owner, actor);
  const hasIssuerLineage = people.length > 1;
  if (!serverPolicy) {
    if (options?.onEvaluation) {
      const decisions: { readonly userId: string; readonly decision: PolicyDecision }[] = [];
      for (const userId of people) {
        const decision = evaluatePolicyKernel({
          facts: {
            userId,
            activeUser: true,
            administrator: false,
            credential: {
              kind: 'retained-author',
              current: true,
              workspaceBound: true,
              readOnly: false,
            },
          },
          target: { kind: 'user' },
          operation: 'llm.gateway.use',
          mutating: false,
        });
        decisions.push({ userId, decision });
      }
      options.onEvaluation({
        effect: 'allow',
        ...(policyRevision !== undefined ? { policyRevision } : {}),
        decisions,
        hasIssuerLineage,
      });
    }
    return true;
  }
  const decisions: { readonly userId: string; readonly decision: PolicyDecision }[] = [];
  for (const userId of people) {
    if (!reader.isUserActive(userId)) return false;
    const decision = evaluatePolicyKernel({
      facts: {
        userId,
        activeUser: true,
        administrator: false,
        credential: {
          kind: 'retained-author',
          current: true,
          workspaceBound: true,
          readOnly: false,
        },
      },
      target: { kind: 'user' },
      operation: 'llm.gateway.use',
      mutating: false,
      serverPolicy,
    });
    decisions.push({ userId, decision });
    if (decision.effect !== 'allow') {
      options?.onEvaluation?.({
        effect: 'deny',
        ...(policyRevision !== undefined ? { policyRevision } : {}),
        decisions,
        hasIssuerLineage,
        decidingUserId: userId,
      });
      return false;
    }
  }
  options?.onEvaluation?.({
    effect: 'allow',
    ...(policyRevision !== undefined ? { policyRevision } : {}),
    decisions,
    hasIssuerLineage,
  });
  return true;
}

/** Authorizes one Workspace against current membership, credential, and policy facts. */
export function authorizeWorkspace(
  owner: AuthorityDataRoot,
  actor: Actor,
  workspaceId: string,
  access: PublicOperationAccess & {
    readonly ignoreServerRestrictions?: boolean;
    readonly vaultCreatorId?: string | null;
    readonly diagnoseOwnedScope?: {
      readonly ownerUserId: string;
      readonly assertAdmitted: () => void;
    };
  }
): AuthorizedWorkspace | null {
  const reader = snapshotAuthorityReader(owner);
  const now = new Date();
  const target = { kind: 'workspace' as const, workspaceId };
  const input = readProductAuthInput(
    reader,
    actor,
    target,
    access.policyOperation,
    access.mutating,
    now
  );
  const client = readClientAuthorityInputs(
    reader,
    actor,
    target,
    access.policyOperation,
    access.mutating,
    now
  );
  const serverPolicy = currentServerPolicy(owner, now, access.ignoreServerRestrictions);
  const scopedInput =
    access.vaultCreatorId && input.target.kind === 'workspace'
      ? { ...input, target: { ...input.target, vaultCreatorId: access.vaultCreatorId } }
      : input;
  try {
    if (
      evaluateWithClientAuthority(scopedInput, client, serverPolicy ? { serverPolicy } : undefined)
        .effect === 'allow'
    )
      return {
        workspaceId,
        isOwner: input.target.kind === 'workspace' && input.target.membership === 'owner',
      };
  } catch (error) {
    if (isPolicyAdmissionUnavailable(error) || isAuthoritySnapshotUnavailable(error)) throw error;
    return null;
  }
  const { credential, activeUser } = input.facts;
  if (
    access.diagnoseOwnedScope?.ownerUserId === actor.userId &&
    input.target.kind === 'workspace' &&
    input.target.active &&
    activeUser &&
    credential.current &&
    credential.workspaceBound &&
    !(access.mutating && credential.readOnly)
  )
    access.diagnoseOwnedScope.assertAdmitted();
  return null;
}

/** Rechecks current presented Token and AuthSession usability strictly from the loaded authority snapshot. */
export function isUsablePresentedCredential(
  owner: AuthorityDataRoot,
  actor: Actor,
  now = new Date()
): boolean {
  return isCredentialUsable(snapshotAuthorityReader(owner), actor, now);
}

/** Returns the uniform non-enumerating Workspace access failure. */
function workspaceAccessDenied(): Response {
  return Response.json(
    ApiErrorSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      code: WORKSPACE_ACCESS_DENIED.code,
      message: WORKSPACE_ACCESS_DENIED.message,
    }),
    { status: WORKSPACE_ACCESS_DENIED.status }
  );
}

/** Rechecks current deployment-administrator authority strictly from the loaded authority snapshot. */
export function requireCurrentDeploymentAdmin(
  owner: AuthorityDataRoot,
  actor: Actor | undefined,
  now = new Date()
): CurrentDeploymentAdminAuthority {
  if (!actor) throw new DeploymentAdminRequiredError();
  return requireDeploymentAdmin(snapshotAuthorityReader(owner), actor, now);
}

/** Checks the existing current-administrator owner without treating unpresented Tokens as authority. */
export function isCurrentDeploymentAdministrator(
  owner: AuthorityDataRoot,
  actor: Actor,
  now = new Date()
): boolean {
  return isDeploymentAdministrator(snapshotAuthorityReader(owner), actor, now);
}

/** Returns the unauthenticated failure when a denied presented credential no longer selects a principal. */
export function unusablePresentedCredentialError(
  owner: AuthorityDataRoot | undefined,
  actor: Actor
): OperationError | null {
  if (!owner || actor.kind !== 'session' || !actor.sessionId) return null;
  const session = readPresentedAuthSession(requireAuthoritySnapshot(owner), actor.sessionId);
  if (session?.userId === actor.userId && session.expiresAt > Date.now()) return null;
  return new OperationError('core.auth.unauthenticated', 'Authentication required.', 401);
}

/** Reclassifies only authorization denials for a monotonically invalidated presented credential. */
export function classifyUnusableCredentialDenial(
  owner: AuthorityDataRoot | undefined,
  actor: Actor,
  error: unknown
): unknown {
  if (
    !(error instanceof OperationError) ||
    (error.code !== WORKSPACE_ACCESS_DENIED.code && error.code !== 'deployment_admin_required')
  )
    return error;
  return unusablePresentedCredentialError(owner, actor) ?? error;
}

/** The person who acts, and everybody who issued the presented credential or one that it came from. */
export function peopleBehind(owner: AuthorityDataRoot, actor: Actor): string[] {
  const reader = snapshotAuthorityReader(owner);
  const token = actor.kind === 'token' && actor.tokenId ? reader.readToken(actor.tokenId) : null;
  const lineage = token && readTokenLineage(reader, token, new Date());
  return [
    ...new Set([
      actor.userId,
      ...(lineage?.issuers ?? []).map(({ ownerUserId }) => ownerUserId),
      ...(lineage?.terminalUserId ? [lineage.terminalUserId] : []),
    ]),
  ];
}

/** Candidate-first collection admission shared by catalog guards and native operation invocation. */
export function authorizedWorkspaceSet(
  owner: AuthorityDataRoot,
  actor: Actor,
  access: Pick<PublicOperationAccess, 'mutating' | 'policyOperation'>
): string[] {
  const authority = requireAuthoritySnapshot(owner);
  if (
    authority.mode !== 'all' ||
    !authority.workspacesComplete ||
    authority.activeWorkspaceIds === undefined
  )
    throw authoritySnapshotUnavailable();
  const administrator = isDeploymentAdministrator(snapshotAuthorityReader(owner, authority), actor);
  const candidates = administrator
    ? authority.activeWorkspaceIds
    : authority.activeWorkspaceIds.filter(
        (workspaceId) =>
          resolveMembershipRelationFromAuthority(owner, authority, workspaceId, actor.userId) !==
          null
      );
  const workspaceIds = candidates.filter((workspaceId) => {
    const row = authority.workspaces[workspaceId];
    return (
      Boolean(row) &&
      row!.status === 'active' &&
      row!.lifecycleState !== 'deleted' &&
      row!.lifecycleState !== 'restoring' &&
      row!.deleteAfter === 0 &&
      isScopeAdmitted(owner.dataRoot, 'workspace', workspaceId) &&
      authorizeWorkspace(owner, actor, workspaceId, access) !== null
    );
  });
  const unauthenticated = unusablePresentedCredentialError(owner, actor);
  if (unauthenticated) throw unauthenticated;
  return workspaceIds;
}

/** Throws typed 503 unless the serving authority snapshot is loaded for this data root. */
export function assertAuthoritySnapshotLoaded(owner: AuthorityDataRoot): void {
  requireAuthoritySnapshot(owner);
}

/** Checks canonical User active state strictly from the loaded authority snapshot. */
export function isCanonicalUserActive(owner: AuthorityDataRoot, userId: string): boolean {
  return isUserActiveFromAuthority(requireAuthoritySnapshot(owner), userId);
}

/** Reads canonical User kind strictly from the loaded authority snapshot; throws 503 if absent. */
export function readCanonicalUserKind(owner: AuthorityDataRoot, userId: string): string | null {
  return snapshotAuthorityReader(owner).readUserKind(userId);
}

/** No tool list, negotiation or operation dispatch precedes this decision. */
export function permitsRemoteMcp(scope: OpenKitAccessTokenScope | undefined) {
  return permitsCredentialCeilings('presented-credential', 'api.call', [
    ['remote', !!scope && credentialPresets[scope]?.remote === true],
  ]);
}

/** Only disclose attribution for the caller whose current credential the writer is settling. */
export function currentAccessTokenActor(owner: AuthorityDataRoot, actor: Actor) {
  return readAccessTokenActor(snapshotAuthorityReader(owner), actor);
}

/** Whether a person is a present, active member of a Workspace, strictly from the loaded authority snapshot. */
export function isWorkspaceMember(
  owner: AuthorityDataRoot,
  workspaceId: string,
  userId: string
): boolean {
  const authority = requireAuthoritySnapshot(owner);
  return resolveMembershipRelationFromAuthority(owner, authority, workspaceId, userId) !== null;
}

/** Names the present stay of a person in a Workspace, or `null` when no stay can be proved. */
export function currentMembershipId(
  owner: AuthorityDataRoot,
  workspaceId: string,
  userId: string
): string | null {
  if (!isWorkspaceMember(owner, workspaceId, userId)) return null;
  const row = workspaceRegistryRowFromAuthority(requireAuthoritySnapshot(owner), workspaceId);
  const snapshot = resolveWorkspaceMembershipSnapshot(
    owner.dataRoot,
    workspaceId,
    row?.generation ?? null
  );
  return snapshot?.members.find((entry) => entry.user_id === userId)?.membership_id ?? null;
}
