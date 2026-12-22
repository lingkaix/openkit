import type { ProductOperation } from '@openkit/config-schema';
import { parseWorkspacePolicyDocument } from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type ActorRef,
  ApiErrorSchema,
  PROTOCOL_VERSION,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import {
  type ApiOperationId,
  OPERATION_METADATA,
  type OperationMetadata,
} from '@openkit/protocol/operations';
import type {
  OpenKitAccessTokenScope,
  WorkspaceInvitation,
  WorkspaceMember,
} from '@openkit/protocol/retained';
import { HTTPException } from 'hono/http-exception';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import type {
  AssistantOperationInvocationContext,
  OperationInvocationContext,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  evaluatePolicyKernel,
  type ProductAccessTarget,
  type ProductPolicyInput,
} from '../policy/workspace-access.js';
import type { CoreDb } from '../storage/db.js';
import { quickChatWorkspaceIdForUser } from '../storage/workspace-owner-records.js';
import { evaluateOpenKitAccessTokenUsability } from './access-token.js';
import {
  accessTokenActor,
  type CurrentDeploymentAdminAuthority,
  DeploymentAdminRequiredError,
  type OpenKitAccessTokenRecord,
} from './access-token-store.js';
import type { Actor, ThreadPolicyActor } from './identity.js';
import {
  listLoadedWorkspaceMembershipSnapshots,
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  resolveWorkspaceAuthoritySnapshot,
  resolveWorkspaceMembershipSnapshot,
  type WorkspaceAuthorityCoreSnapshot,
  type WorkspaceAuthorityRegistryFact,
} from './identity-port.js';
import {
  credentialLimits,
  credentialPresets,
  type EntryFacts,
  entryClasses,
  type PublicOperationAccess,
} from './operation-access.js';
import {
  readThreadPolicyAncestors,
  readThreadPolicyFacts,
  type ThreadVisibilityReadPort,
} from './thread-visibility.js';

/** Narrow owner accepted by every serving authorization helper: decisions use only the loaded authority snapshot. */
export type AuthorityDataRoot = Pick<CoreDb, 'dataRoot'>;

/** Minimal read port required for Thread audience and scheduled-event disclosure checks. */
export interface ThreadAudienceStorePort extends ThreadVisibilityReadPort {
  getTurnById(turnId: string): { readonly agentId?: string | null | undefined };
  getTurnLineage(
    turn: ReturnType<ThreadAudienceStorePort['getTurnById']>
  ): { readonly launchId?: string | null | undefined } | null | undefined;
}

export type { ProductAccessTarget } from '../policy/workspace-access.js';
/** Canonical target of the existing product-authorization entry, also used by credential adapters. */
export { credentialLimits } from './operation-access.js';
export { type CurrentDeploymentAdminAuthority, DeploymentAdminRequiredError };

/** Current eligibility cause; ownership remains a separate registry identity. */
export type WorkspaceAuthority = 'member' | 'administrator';

/** Actual Kernel evaluation and current non-secret authority facts for one Workspace effect. */
export interface WorkspaceAuthorityEvaluation {
  /** Decision returned by the existing Policy adapter, before authority effect mapping. */
  readonly decision: PolicyDecision;
  /** Current canonical facts supplied only when evaluation capture is requested. */
  readonly facts: {
    /** Canonical addressed Workspace. */
    readonly workspaceId: string;
    /** Concrete requested product operation. */
    readonly operation: string;
    /** Canonical user responsible for this effect. */
    readonly responsibleUserId: string;
    /** Eligibility cause; this does not grant registry ownership. */
    readonly relation: WorkspaceAuthority;
    /** Exact presented bearer identity, absent for actors without a bearer. */
    readonly presentedTokenId: string | null;
    /** Current canonical membership revision, absent for administrator eligibility. */
    readonly membershipRevision: number | null;
    /** Safe presented Token lifecycle facts; never Token material or hashes. */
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

/** Authorized Workspace context exposed to one guarded handler. */
export type WorkspaceAccess =
  | {
      /** Single-Workspace authorization result. */
      readonly kind: 'workspace';
      /** Canonical authorized Workspace id. */
      readonly workspaceId: string;
      /** Whether the actor is the actual registry owner; eligibility has no owner ceiling. */
      readonly isOwner: boolean;
      /** Product operation allowed by the policy adapter. */
      readonly policyOperation: ProductOperation;
    }
  | {
      /** Multi-Workspace collection authorization result. */
      readonly kind: 'workspace-set';
      /** Canonical authorized Workspace ids. */
      readonly workspaceIds: string[];
      /** Product operation allowed for every returned Workspace. */
      readonly policyOperation: ProductOperation;
    };

/** One successful single-Workspace policy result. */
interface AuthorizedWorkspace {
  /** Actual ownership identity; this does not grant a permission tier. */
  readonly isOwner: boolean;
  /** Canonical Workspace id. */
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

function requireAuthoritySnapshot(owner: AuthorityDataRoot): WorkspaceAuthorityCoreSnapshot {
  const authority = resolveWorkspaceAuthoritySnapshot(owner.dataRoot);
  if (!authority) throw authoritySnapshotUnavailable();
  return authority;
}

function isUserActiveFromAuthority(
  authority: WorkspaceAuthorityCoreSnapshot,
  userId: string
): boolean {
  if (!Object.hasOwn(authority.users, userId)) {
    throw authoritySnapshotUnavailable();
  }
  return authority.users[userId]!.active;
}

function readTokenFromAuthority(
  authority: WorkspaceAuthorityCoreSnapshot,
  tokenId: string
): OpenKitAccessTokenRecord | null {
  if (Object.hasOwn(authority.tokensById, tokenId)) {
    return authority.tokensById[tokenId]!;
  }
  if (
    (authority.actor?.kind === 'token' && authority.actor.tokenId === tokenId) ||
    authority.queriedTokenIds?.includes(tokenId)
  ) {
    return null;
  }
  throw authoritySnapshotUnavailable();
}

/** Reads one access token strictly from the loaded Core authority snapshot; throws 503 if absent from the snapshot. */
export function readTokenFromAuthoritySnapshot(
  owner: AuthorityDataRoot,
  tokenId: string
): OpenKitAccessTokenRecord | null {
  return readTokenFromAuthority(requireAuthoritySnapshot(owner), tokenId);
}

function readTokenLineageFromAuthority(
  authority: WorkspaceAuthorityCoreSnapshot,
  token: OpenKitAccessTokenRecord,
  now: Date
): { issuers: OpenKitAccessTokenRecord[]; terminalUserId: string | null } | null {
  if (!Object.hasOwn(authority.tokensById, token.tokenId)) {
    throw authoritySnapshotUnavailable();
  }
  if (token.runSubject || (token.scope === 'user' && !token.principalRef)) return null;
  if (token.principalRef?.delegation) {
    if (token.scope !== 'server-admin' || token.principalRef.id !== token.tokenId) return null;
  } else if (token.principalRef) {
    const root = authority.tokensById[token.principalRef.id] ?? null;
    if (
      token.scope === 'server-admin' ||
      !root ||
      root.principalRef?.id !== token.principalRef.id ||
      root.ownerUserId !== token.ownerUserId
    )
      return null;
  }
  const issuers: OpenKitAccessTokenRecord[] = [];
  const visited = new Set<string>();
  let current = token;
  let delegatedOwner: string | null = null;
  for (let depth = 0; depth < 64; depth += 1) {
    if (
      visited.has(current.tokenId) ||
      !isUserActiveFromAuthority(authority, current.ownerUserId) ||
      !evaluateOpenKitAccessTokenUsability(current, now).usable
    )
      return null;
    visited.add(current.tokenId);
    if (current.principalRef?.delegation === 'operations') {
      if (current.scope !== 'server-admin' || current.principalRef.id !== current.tokenId)
        return null;
      delegatedOwner = current.ownerUserId;
    }
    const issuer = current.issuerRef;
    if (!issuer) {
      if (delegatedOwner) return { issuers, terminalUserId: delegatedOwner };
      return token.principalRef ? null : { issuers, terminalUserId: null };
    }
    if (issuer.kind === 'user')
      return isUserActiveFromAuthority(authority, issuer.id)
        ? { issuers, terminalUserId: issuer.id }
        : null;
    const next = authority.tokensById[issuer.id] ?? null;
    if (!next) return null;
    issuers.push(next);
    current = next;
  }
  return null;
}

function resolveSessionAdminTokenFromAuthority(
  authority: WorkspaceAuthorityCoreSnapshot,
  ownerUserId: string,
  now: Date
): string | null {
  const user = Object.hasOwn(authority.users, ownerUserId)
    ? authority.users[ownerUserId]
    : undefined;
  if (
    !user ||
    user.defaultServerAdminTokenUnsupported ||
    user.ownedServerAdminTokens === undefined
  ) {
    throw authoritySnapshotUnavailable();
  }
  if (!user.active) return null;
  const usable = user.ownedServerAdminTokens.filter(
    (token) =>
      evaluateOpenKitAccessTokenUsability(token, now).usable &&
      readTokenLineageFromAuthority(authority, token, now) !== null
  );
  if (usable.length === 0) return null;
  if (
    user.defaultServerAdminTokenId &&
    usable.some((token) => token.tokenId === user.defaultServerAdminTokenId)
  ) {
    return user.defaultServerAdminTokenId;
  }
  return usable[0]?.tokenId ?? null;
}

function readPresentedAuthSession(
  authority: WorkspaceAuthorityCoreSnapshot,
  sessionId: string
): { readonly userId: string; readonly expiresAt: number } | undefined {
  if (
    authority.actor?.kind === 'session' &&
    authority.actor.sessionId === sessionId &&
    authority.presentedSession !== undefined
  ) {
    return authority.presentedSession ?? undefined;
  }
  throw authoritySnapshotUnavailable();
}

function workspaceRegistryRowFromAuthority(
  authority: WorkspaceAuthorityCoreSnapshot,
  workspaceId: string
): WorkspaceAuthorityRegistryFact | null {
  if (
    !authority.workspacesComplete ||
    (authority.mode !== 'all' && authority.targetWorkspaceId !== workspaceId)
  ) {
    throw authoritySnapshotUnavailable();
  }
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
  if (!isUserActiveFromAuthority(authority, userId)) {
    return null;
  }
  const row = workspaceRegistryRowFromAuthority(authority, workspaceId);
  if (
    !row ||
    row.status !== 'active' ||
    row.lifecycleState === 'deleted' ||
    row.lifecycleState === 'restoring' ||
    row.generation === null
  ) {
    return null;
  }
  const snapshot = resolveWorkspaceMembershipSnapshot(owner.dataRoot, workspaceId, row.generation);
  if (!snapshot) {
    if (authority.mode === 'workspace' && row.lifecycleState === 'active') {
      throw authoritySnapshotUnavailable();
    }
    return null;
  }
  const member = snapshot.members.find((entry) => entry.user_id === userId);
  const ownerMember = snapshot.members.find((entry) => entry.user_id === row.ownerUserId);
  if (member?.status !== 'active' || ownerMember?.status !== 'active') {
    return null;
  }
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
  ) {
    return null;
  }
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

/** Compares immutable ActorRef fields without relying on JSON key order. */
function sameActorRef(left: ActorRef, right: ActorRef): boolean {
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    (left.kind === 'user' ||
      (right.kind !== 'user' && left.responsibleUserId === right.responsibleUserId))
  );
}

/**
 * Requires a handler-owned child to belong to its already authorized Workspace.
 */
export function assertAuthorizedWorkspaceLineage(
  access: WorkspaceAccess | undefined,
  actualWorkspaceId: string | null
): asserts access is Extract<WorkspaceAccess, { kind: 'workspace' }> {
  if (access?.kind !== 'workspace' || access.workspaceId !== actualWorkspaceId) {
    throw new HTTPException(403, { res: workspaceAccessDenied() });
  }
}

/**
 * Evaluates an additional Workspace through the same actor and policy intersection as a guarded request.
 */
export function isWorkspaceOperationAuthorized(
  owner: AuthorityDataRoot,
  actor: Actor,
  workspaceId: string,
  access: Pick<PublicOperationAccess, 'mutating' | 'policyOperation'> & {
    readonly authentication?: PublicOperationAccess['authentication'];
  }
): boolean {
  return authorizeWorkspace(owner, actor, workspaceId, access) !== null;
}

/** Reads retained human eligibility facts without presenting a credential for a live effect. */
function currentServerPolicyAuthorEligibility(
  authority: WorkspaceAuthorityCoreSnapshot,
  humanId: string,
  now = Date.now()
): boolean {
  if (!Number.isFinite(now)) return false;
  if (!Object.hasOwn(authority.users, humanId)) {
    throw authoritySnapshotUnavailable();
  }
  const userFact = authority.users[humanId]!;
  if (!userFact.kind || !['local', 'human'].includes(userFact.kind)) return false;
  return (
    userFact.active &&
    (userFact.kind === 'local' ||
      resolveSessionAdminTokenFromAuthority(authority, humanId, new Date(now)) !== null)
  );
}

/** Evaluates current retained-human Server authority; it cannot supply a live caller credential. */
export function isCurrentServerPolicyAuthor(
  owner: AuthorityDataRoot,
  humanId: string,
  now = Date.now()
): boolean {
  if (!Number.isFinite(now)) return false;
  const authority = requireAuthoritySnapshot(owner);
  return (
    evaluatePolicyKernel({
      facts: {
        userId: humanId,
        activeUser: isUserActiveFromAuthority(authority, humanId),
        administrator: currentServerPolicyAuthorEligibility(authority, humanId, now),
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

/** Rereads current resource Policy authors; lost author authority never makes a boundary unmanaged. */
export function readCurrentWorkspacePolicy(input: {
  readonly coreDb: AuthorityDataRoot;
  readonly workspaceId: string;
  readonly policy: unknown;
}) {
  const document = parseWorkspacePolicyDocument(input.workspaceId, input.policy);
  for (const statement of document.statements) {
    if (statement.state !== 'active') continue;
    if (
      statement.author.kind !== 'human' ||
      !currentWorkspaceAuthority(
        input.coreDb,
        input.workspaceId,
        { kind: 'user', id: statement.author.id },
        'workspace.configure',
        true,
        undefined,
        { retainedPolicyAuthor: true, dependencyFailure: 'throw' }
      )
    )
      throw new Error('Workspace Policy author no longer has current authority.');
  }
  return document;
}

/**
 * Composes current Workspace authority from one actor, active membership, policy operation, and caller-owned effect authority.
 */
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
    if (!effectAuthority) {
      return null;
    }
    const authority = requireAuthoritySnapshot(owner);
    const presentedActor = requestActor;
    if (requestActor?.kind === 'session' && requestActor.adminTokenId !== undefined)
      requestActor = {
        kind: 'token',
        userId: requestActor.userId,
        tokenId: requestActor.adminTokenId,
        tokenScope: 'server-admin',
      };
    const responsibleUserId = responsibleUserIdForActor(actor);
    if (!responsibleUserId) return null;
    if (requestActor && requestActor.userId !== responsibleUserId) return null;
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
      policySubject.principal.kind === 'human' &&
      policySubject.principal.id === responsibleUserId &&
      policySubject.actor.kind === 'agent' &&
      policySubject.actor.responsibleUserId === responsibleUserId &&
      policySubject.responsibleHumanId === responsibleUserId &&
      policySubject.onBehalfOf === null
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
    if (
      requestActor?.kind === 'token' &&
      requestActor.tokenScope === 'server-admin' &&
      actor.kind !== 'user' &&
      !(
        presentedActor?.kind === 'token' &&
        actor.kind === 'integration' &&
        actor.id === presentedActor.tokenId
      )
    )
      return null;
    const administrator = requestActor
      ? requestActor.kind === 'token' &&
        requestActor.tokenScope === 'server-admin' &&
        isCurrentDeploymentAdministrator(owner, requestActor)
      : !!(
          options?.retainedPolicyAuthor &&
          actor.kind === 'user' &&
          currentServerPolicyAuthorEligibility(authority, actor.id)
        );
    const membership = resolveMembershipRelationFromAuthority(
      owner,
      authority,
      workspaceId,
      responsibleUserId
    );
    const activeUser = isUserActiveFromAuthority(authority, responsibleUserId);
    const activeWorkspace = isActiveRegisteredWorkspace(authority, workspaceId);
    const credentialCurrent =
      (!presentedActor || isUsablePresentedCredential(owner, presentedActor)) &&
      (!requestActor || isUsablePresentedCredential(owner, requestActor));
    const limits = requestActor
      ? credentialLimits(requestActor, workspaceId)
      : { workspaceBound: true, readOnly: false };
    const credentialBound = limits.workspaceBound;
    const clientAuthority = requestActor
      ? readCurrentClientAuthorityInputs(
          owner,
          requestActor,
          { kind: 'workspace', workspaceId },
          operation,
          options?.mutating ?? true,
          new Date()
        )
      : null;
    let decision = evaluatePolicyKernel({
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
      target: {
        kind: 'workspace',
        workspaceId,
        active: activeWorkspace,
        membership,
      },
      operation,
      mutating: options?.mutating ?? true,
      ...(options?.policy ? { policy: options.policy } : {}),
      ...(options?.delegatedRefresh ? { delegatedRefresh: options.delegatedRefresh } : {}),
    });
    if (clientAuthority)
      decision = evaluatePolicyKernel({
        ...clientAuthority,
        userKernel: decision,
        issuerChain:
          clientAuthority.issuerChain?.map(({ input: issuerInput, ...issuer }) => ({
            ...issuer,
            kernel: evaluatePolicyKernel({
              ...issuerInput,
              ...(options?.delegatedRefresh ? { delegatedRefresh: options.delegatedRefresh } : {}),
            }),
          })) ?? null,
      });
    if (
      !activeUser ||
      !activeWorkspace ||
      !credentialCurrent ||
      (!administrator && (!membership || !credentialBound))
    )
      return null;
    const relation: WorkspaceAuthority = administrator ? 'administrator' : 'member';
    const effect = decision.effect;
    if (options?.onEvaluation) {
      const member =
        relation === 'member'
          ? getWorkspaceMemberFromAuthority(owner, authority, workspaceId, responsibleUserId)
          : null;
      if (relation === 'member' && !member) {
        throw new Error('Workspace authority evaluation lost its canonical membership facts.');
      }
      const tokenId = requestActor?.kind === 'token' ? requestActor.tokenId : null;
      const token = tokenId ? readTokenFromAuthority(authority, tokenId) : null;
      if (requestActor?.kind === 'token' && !token) {
        throw new Error('Workspace authority evaluation lost its presented Token facts.');
      }
      options.onEvaluation({
        decision,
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
    return effect === 'allow' ? relation : null;
  } catch (error) {
    if (options?.dependencyFailure === 'throw' || isAuthoritySnapshotUnavailable(error)) {
      throw error;
    }
    return null;
  }
}

/** Reads current facts before the evaluator-only boundary; Server refusals retain their public causes. */
export function evaluateProductAuthorization(
  owner: AuthorityDataRoot | undefined,
  actor: Actor,
  target:
    | { readonly kind: 'user'; readonly userId?: string }
    | { readonly kind: 'invitation'; readonly invitationId: string }
    | { readonly kind: 'server'; readonly family?: string | undefined }
    | {
        readonly kind: 'workspace';
        readonly workspaceId: string;
        readonly deletedRecovery?: true;
        readonly deletionAccess?: true;
      },
  operation: string,
  mutating = false,
  now = new Date(),
  context?: ProductPolicyInput['context']
): PolicyDecision {
  if (!owner && (actor.kind !== 'local' || target.kind !== 'server'))
    throw new HTTPException(503, { message: 'Operation authority storage is unavailable.' });
  const input = owner
    ? readProductAuthorizationInput(owner, actor, target, operation, mutating, now)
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
          kind: 'server' as const,
          family: target.kind === 'server' ? target.family : undefined,
        },
        operation,
        mutating,
      };
  const clientAuthority = owner
    ? readCurrentClientAuthorityInputs(owner, actor, target, operation, mutating, now)
    : null;
  let decision: PolicyDecision;
  try {
    decision = evaluateCurrentAuthority(input, clientAuthority, context);
  } catch (error) {
    if (target.kind !== 'server') throw error;
    throw new HTTPException(403, { res: workspaceAccessDenied(), cause: error });
  }
  if (target.kind === 'server' && decision.effect !== 'allow' && !input.facts.administrator)
    throw new DeploymentAdminRequiredError();
  return decision;
}

function evaluateCurrentAuthority(
  input: ProductPolicyInput,
  clientAuthority: ReturnType<typeof readCurrentClientAuthorityInputs>,
  context?: ProductPolicyInput['context']
) {
  const userKernel = evaluatePolicyKernel({ ...input, ...(context ? { context } : {}) });
  if (!clientAuthority) return userKernel;
  return evaluatePolicyKernel({
    ...clientAuthority,
    userKernel,
    issuerChain:
      clientAuthority.issuerChain?.map(({ input: issuerInput, ...issuer }) => ({
        ...issuer,
        kernel: evaluatePolicyKernel({ ...issuerInput, ...(context ? { context } : {}) }),
      })) ?? null,
  });
}

/** Reads actual client and issuer facts before the evaluator-only refusal boundary. */
function readCurrentClientAuthorityInputs(
  owner: AuthorityDataRoot,
  actor: Actor,
  target: Parameters<typeof evaluateProductAuthorization>[2],
  operation: string,
  mutating: boolean,
  now: Date
) {
  const authority = requireAuthoritySnapshot(owner);
  const token =
    actor.kind === 'token' && actor.tokenId
      ? readTokenFromAuthority(authority, actor.tokenId)
      : null;
  if (!token?.principalRef || token.principalRef.delegation) return null;
  const lineage = readTokenLineageFromAuthority(authority, token, now);
  const issuerChain = lineage?.terminalUserId
    ? [
        ...lineage.issuers.map((issuer) => ({
          principal: accessTokenActor(issuer),
          active:
            isUserActiveFromAuthority(authority, issuer.ownerUserId) &&
            evaluateOpenKitAccessTokenUsability(issuer, now).usable,
          input: readProductAuthorizationInput(
            owner,
            {
              kind: 'token',
              userId: issuer.ownerUserId,
              tokenId: issuer.tokenId,
              tokenScope: issuer.scope,
              tokenWorkspaceIds: issuer.workspaceIds,
            },
            target,
            operation,
            mutating,
            now
          ),
        })),
        (() => {
          const issuerUserId = lineage.terminalUserId!;
          const current = readProductAuthorizationInput(
            owner,
            { kind: 'session', userId: issuerUserId },
            target,
            operation,
            mutating,
            now
          );
          return {
            principal: { kind: 'user' as const, id: issuerUserId },
            active: isUserActiveFromAuthority(authority, issuerUserId),
            input: {
              ...current,
              facts: {
                ...current.facts,
                administrator: currentServerPolicyAuthorEligibility(
                  authority,
                  issuerUserId,
                  now.getTime()
                ),
                credential: {
                  kind: 'retained-author' as const,
                  current: isUserActiveFromAuthority(authority, issuerUserId),
                  workspaceBound: true,
                  readOnly: false,
                },
              },
            },
          };
        })(),
      ]
    : null;
  const current = readProductAuthorizationInput(owner, actor, target, operation, mutating, now);
  return {
    binding: {
      principal: {
        kind: 'integration' as const,
        id: token.principalRef.id,
        responsibleUserId: token.ownerUserId,
      },
      principalOwnerUserId: token.ownerUserId,
      token,
    },
    operation,
    target: current.target,
    native: { workspaceScoped: target.kind === 'workspace', mutating },
    issuerChain,
  };
}

/** Keeps current authority-read failures outside the caller's evaluator-only refusal boundary. */
function readProductAuthorizationInput(
  owner: AuthorityDataRoot,
  actor: Actor,
  target:
    | { readonly kind: 'user'; readonly userId?: string }
    | { readonly kind: 'invitation'; readonly invitationId: string }
    | { readonly kind: 'server'; readonly family?: string | undefined }
    | {
        readonly kind: 'workspace';
        readonly workspaceId: string;
        readonly deletedRecovery?: true;
        readonly deletionAccess?: true;
      },
  operation: string,
  mutating = false,
  now = new Date()
): ProductPolicyInput {
  const authority = requireAuthoritySnapshot(owner);
  const administrator = isCurrentDeploymentAdministrator(owner, actor, now);
  const currentTarget: ProductAccessTarget =
    target.kind === 'workspace'
      ? {
          kind: 'workspace',
          workspaceId: target.workspaceId,
          active: isActiveRegisteredWorkspace(authority, target.workspaceId),
          membership: resolveMembershipRelationFromAuthority(
            owner,
            authority,
            target.workspaceId,
            actor.userId
          ),
          ...(target.deletionAccess
            ? {
                deletionAccess: (() => {
                  const row = workspaceRegistryRowFromAuthority(authority, target.workspaceId);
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
                    owner: row?.ownerUserId === actor.userId,
                    pending,
                  };
                })(),
              }
            : {}),
          ...(target.deletedRecovery
            ? {
                deletedRecovery: (() => {
                  const row = workspaceRegistryRowFromAuthority(authority, target.workspaceId);
                  return {
                    ownerActive:
                      !!row &&
                      ['deleted', 'active'].includes(row.status) &&
                      isUserActiveFromAuthority(authority, row.ownerUserId),
                    originalOwner: row?.ownerUserId === actor.userId,
                  };
                })(),
              }
            : {}),
        }
      : target.kind === 'user'
        ? {
            kind: 'user',
            ...(target.userId !== undefined ? { userId: target.userId } : {}),
            active: isUserActiveFromAuthority(authority, target.userId ?? actor.userId),
            ...(target.userId === undefined && actor.selfMemoryAccess
              ? { memory: actor.selfMemoryAccess }
              : {}),
          }
        : target.kind === 'invitation'
          ? {
              ...target,
              inviteeUserId:
                getWorkspaceInvitationFromAuthority(owner, target.invitationId, now)
                  ?.inviteeUserId ?? null,
            }
          : target;
  return {
    facts: {
      userId: actor.userId,
      activeUser: isUserActiveFromAuthority(authority, actor.userId),
      administrator,
      credential: {
        kind: actor.kind,
        current: isUsablePresentedCredential(owner, actor, now),
        ...credentialLimits(actor, target.kind === 'workspace' ? target.workspaceId : undefined),
      },
    },
    target: currentTarget,
    operation,
    mutating,
  };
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
  mutating = false
): boolean {
  const input = readProductAuthorizationInput(
    owner,
    actor,
    { kind: 'user' },
    operation,
    mutating,
    new Date()
  );
  const authority = readCurrentClientAuthorityInputs(
    owner,
    actor,
    { kind: 'user' },
    operation,
    mutating,
    new Date()
  );
  try {
    return evaluateCurrentAuthority(input, authority).effect === 'allow';
  } catch {
    return false;
  }
}

/**
 * Checks current initiating-user or administrator retry authority from the loaded snapshot.
 * Exact terminal receipt verification stays in the Workspace deletion operation inside the storage worker.
 */
export function hasWorkspaceDeletionRetryAuthority(
  owner: AuthorityDataRoot,
  actor: Actor,
  workspaceId: string,
  request: {
    readonly dataRoot: string;
    readonly requestId: string;
    readonly deletionRequest?: {
      readonly originalOwnerUserId: string;
      readonly initiatingUserId: string;
    };
  }
): boolean {
  const current = currentWorkspaceDeletionRetryCoreAuthority(owner, actor, workspaceId);
  if (!current) return false;
  if (current.terminalLifecycle) {
    return current.administrator || current.ownerUserId === actor.userId;
  }
  if (current.administrator) return true;
  if (request.deletionRequest) {
    return (
      request.deletionRequest.originalOwnerUserId === current.ownerUserId &&
      request.deletionRequest.initiatingUserId === actor.userId
    );
  }
  return current.ownerUserId === actor.userId;
}

/** Reads the original current Core eligibility strictly from the loaded authority snapshot. */
function currentWorkspaceDeletionRetryCoreAuthority(
  owner: AuthorityDataRoot,
  actor: Actor,
  workspaceId: string
): Readonly<{ ownerUserId: string; administrator: boolean; terminalLifecycle: boolean }> | null {
  const authority = requireAuthoritySnapshot(owner);
  if (
    !isUserActiveFromAuthority(authority, actor.userId) ||
    !isUsablePresentedCredential(owner, actor)
  )
    return null;
  if (actor.kind === 'token' && !isUsablePresentedServerAdminToken(owner, actor)) {
    const limits = credentialLimits(actor, workspaceId);
    if (limits.readOnly || !limits.workspaceBound) {
      return null;
    }
  }
  const row = workspaceRegistryRowFromAuthority(authority, workspaceId);
  if (
    !row ||
    !isUserActiveFromAuthority(authority, row.ownerUserId) ||
    (row.lifecycleState !== 'deleted' && row.status !== 'deleting' && row.status !== 'deleted')
  ) {
    return null;
  }
  return {
    ownerUserId: row.ownerUserId,
    administrator: isCurrentDeploymentAdministrator(owner, actor),
    terminalLifecycle: row.lifecycleState === 'deleted',
  };
}

/** Revalidates the same Core predicates using only the original request facts already selected by its lifecycle owner. */
export function hasWorkspaceDeletionRetryAuthorityForRequest(
  owner: AuthorityDataRoot,
  actor: Actor,
  workspaceId: string,
  request: { readonly originalOwnerUserId: string; readonly initiatingUserId: string }
): boolean {
  const current = currentWorkspaceDeletionRetryCoreAuthority(owner, actor, workspaceId);
  return (
    !!current &&
    !current.terminalLifecycle &&
    (current.administrator ||
      (request.originalOwnerUserId === current.ownerUserId &&
        request.initiatingUserId === actor.userId))
  );
}

/**
 * Authorizes one Workspace against current membership, credential, and policy facts.
 */
export function authorizeWorkspace(
  owner: AuthorityDataRoot,
  actor: Actor,
  workspaceId: string,
  access: Pick<PublicOperationAccess, 'mutating' | 'policyOperation'> & {
    readonly authentication?: PublicOperationAccess['authentication'];
    readonly diagnoseOwnedScope?: {
      readonly ownerUserId: string;
      readonly assertAdmitted: () => void;
    };
  }
): AuthorizedWorkspace | null {
  const input = readProductAuthorizationInput(
    owner,
    actor,
    { kind: 'workspace', workspaceId },
    access.policyOperation,
    access.mutating,
    new Date()
  );
  const authority = readCurrentClientAuthorityInputs(
    owner,
    actor,
    { kind: 'workspace', workspaceId },
    access.policyOperation,
    access.mutating,
    new Date()
  );
  try {
    const decision = evaluateCurrentAuthority(input, authority);
    if (decision.effect === 'allow') {
      return {
        workspaceId,
        isOwner: input.target.kind === 'workspace' && input.target.membership === 'owner',
      };
    }
  } catch {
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

/** Audience is checked after selected-Workspace authority and before addressed content. */
export function requireThreadAudience(
  store: ThreadAudienceStorePort,
  owner: AuthorityDataRoot,
  entry:
    | Exclude<OperationInvocationContext, { kind: 'bootstrap' }>
    | AssistantOperationInvocationContext,
  workspaceId: string,
  threadId: string,
  operation = 'thread.read',
  retained?: { readonly quickChatWorkspaceIdForUser: (userId: string) => string }
): void {
  const userId =
    entry.kind === 'worker' ? responsibleUserIdForActor(entry.actor) : entry.actor.userId;
  try {
    const retainedWorkspace = retained ? store.getWorkspace(workspaceId) : undefined;
    let actor: ThreadPolicyActor = { kind: 'user', userId: userId! };
    if (entry.kind === 'worker') {
      const turn = store.getTurnById(entry.lineage.turnId);
      if (!turn.agentId || store.getTurnLineage(turn)?.launchId !== entry.lineage.launchId)
        throw new Error('Thread access denied.');
      actor = {
        kind: 'agent',
        userId: userId!,
        agentId: turn.agentId,
        processId: entry.lineage.launchId,
      };
    }
    const thread = store.getThread(workspaceId, threadId);
    if (
      evaluatePolicyKernel(
        readThreadPolicyFacts({
          workspaceId,
          thread,
          ancestorThreadIds: readThreadPolicyAncestors(store, thread),
          userId: userId!,
          administrator:
            entry.kind !== 'worker' && isCurrentDeploymentAdministrator(owner, entry.actor),
          personalWorkspaceId: retained
            ? retainedWorkspace!.kind === 'personal'
              ? retained.quickChatWorkspaceIdForUser(userId!)
              : undefined
            : store.getWorkspace(workspaceId).kind === 'personal'
              ? quickChatWorkspaceIdForUser(userId!, store.getDataRoot())
              : undefined,
          actor,
          operation,
          policy: store.getWorkspaceResourceAccess(workspaceId),
        })
      ).effect !== 'allow'
    )
      throw new Error('Thread access denied.');
  } catch (cause) {
    if (isAuthoritySnapshotUnavailable(cause)) throw cause;
    throw new OperationError('not_found', 'Thread not found.', 404, { cause });
  }
}

/**
 * True when the actor is a presented usable server-admin bearer token.
 */
export function isUsablePresentedServerAdminToken(
  owner: AuthorityDataRoot,
  actor: Actor,
  now = new Date()
): boolean {
  return (
    actor.kind === 'token' &&
    actor.tokenScope === 'server-admin' &&
    isUsablePresentedCredential(owner, actor, now)
  );
}

/**
 * Rechecks current presented Token and AuthSession usability strictly from the loaded authority snapshot.
 */
export function isUsablePresentedCredential(
  owner: AuthorityDataRoot,
  actor: Actor,
  now = new Date()
): boolean {
  const authority = requireAuthoritySnapshot(owner);
  if (actor.kind === 'session' && actor.sessionId) {
    const session = readPresentedAuthSession(authority, actor.sessionId);
    return (
      session?.userId === actor.userId &&
      session.expiresAt > now.getTime() &&
      isUserActiveFromAuthority(authority, actor.userId)
    );
  }
  if (actor.kind !== 'token') {
    return true;
  }
  if (!actor.tokenId || !actor.tokenScope) {
    return false;
  }
  if (!isUserActiveFromAuthority(authority, actor.userId)) {
    return false;
  }
  const token = readTokenFromAuthority(authority, actor.tokenId);
  return (
    token?.ownerUserId === actor.userId &&
    token.scope === actor.tokenScope &&
    (actor.tokenWorkspaceIds ?? []).every((id) => token.workspaceIds.includes(id)) &&
    evaluateOpenKitAccessTokenUsability(token, now).usable &&
    readTokenLineageFromAuthority(authority, token, now) !== null
  );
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
  if (!actor) {
    throw new DeploymentAdminRequiredError();
  }
  const authority = requireAuthoritySnapshot(owner);
  if (!isUserActiveFromAuthority(authority, actor.userId)) {
    throw new DeploymentAdminRequiredError();
  }
  if (actor.kind === 'local') {
    return { tokenId: null, userId: actor.userId };
  }
  if (actor.kind === 'session') {
    if (!actor.adminTokenId) {
      throw new DeploymentAdminRequiredError();
    }
    const tokenId = resolveSessionAdminTokenFromAuthority(authority, actor.userId, now);
    if (tokenId) {
      return { tokenId, userId: actor.userId };
    }
    throw new DeploymentAdminRequiredError();
  }
  if (!actor.tokenId || actor.tokenScope !== 'server-admin') {
    throw new DeploymentAdminRequiredError();
  }
  const token = readTokenFromAuthority(authority, actor.tokenId);
  if (
    token?.ownerUserId === actor.userId &&
    token.scope === 'server-admin' &&
    evaluateOpenKitAccessTokenUsability(token, now).usable &&
    readTokenLineageFromAuthority(authority, token, now) !== null
  ) {
    return { tokenId: token.tokenId, userId: actor.userId };
  }
  throw new DeploymentAdminRequiredError();
}

/** Checks the existing current-administrator owner without treating unpresented Tokens as authority. */
export function isCurrentDeploymentAdministrator(
  owner: AuthorityDataRoot,
  actor: Actor,
  now = new Date()
): boolean {
  try {
    requireCurrentDeploymentAdmin(owner, actor, now);
    return true;
  } catch (error) {
    if (error instanceof DeploymentAdminRequiredError) return false;
    throw error;
  }
}

/** Returns the unauthenticated failure when a denied presented credential no longer selects a principal. */
export function unusablePresentedCredentialError(
  owner: AuthorityDataRoot | undefined,
  actor: Actor
): OperationError | null {
  if (!owner || actor.kind !== 'session' || !actor.sessionId) return null;
  const authority = requireAuthoritySnapshot(owner);
  const session = readPresentedAuthSession(authority, actor.sessionId);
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
  ) {
    throw authoritySnapshotUnavailable();
  }
  const administrator = isCurrentDeploymentAdministrator(owner, actor);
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

/** Checks canonical User active state strictly from the loaded authority snapshot. */
export function isCanonicalUserActive(owner: AuthorityDataRoot, userId: string): boolean {
  return isUserActiveFromAuthority(requireAuthoritySnapshot(owner), userId);
}

/** Captures current authority; callers supply their real admitted context. */
export function bindPolicyPort(
  store: Parameters<typeof requireThreadAudience>[0],
  owner: AuthorityDataRoot
): import('./policy-port.js').PolicyPort {
  return {
    authorizeWorkspace: authorizeWorkspace.bind(undefined, owner),
    checkThreadAudience: requireThreadAudience.bind(undefined, store, owner),
  };
}

export type { PolicyPort } from './policy-port.js';

function permitsCredential(
  principal: string,
  operation: ProductOperation,
  ceilings: readonly (readonly [string, boolean])[]
) {
  try {
    return evaluatePolicyKernel({ principal, operation, ceilings }).effect === 'allow';
  } catch {
    return false;
  }
}

/** An unclassified entry still requires its ordinary resource decision. */
export function permitsEntry(facts: EntryFacts) {
  const ceilings = entryClasses(facts);
  return !ceilings.length || permitsCredential(facts.principal, facts.policyOperation, ceilings);
}

/** No tool list, negotiation or operation dispatch precedes this decision. */
export function permitsRemoteMcp(scope: OpenKitAccessTokenScope | undefined) {
  return permitsCredential('presented-credential', 'api.call', [
    ['remote', !!scope && credentialPresets[scope]?.remote === true],
  ]);
}

/** Only disclose attribution for the caller whose current credential the writer is settling. */
export function currentAccessTokenActor(owner: AuthorityDataRoot, actor: Actor) {
  const authority = requireAuthoritySnapshot(owner);
  const token =
    actor.kind === 'token' && actor.tokenId
      ? readTokenFromAuthority(authority, actor.tokenId)
      : null;
  if (!token || token.ownerUserId !== actor.userId)
    throw new Error('Access-token attribution requires the current owner.');
  return accessTokenActor(token);
}

/** Repeat the same credential ceilings with the current binding after a native writer wait. */
export function permitsNativeEntry(
  owner: AuthorityDataRoot,
  actor: Actor,
  operation: ApiOperationId,
  input: Readonly<Record<string, unknown>> = {},
  ceremony?: { owner: boolean; bootstrap: boolean }
) {
  const metadata = Object.hasOwn(OPERATION_METADATA, operation)
    ? (OPERATION_METADATA as Readonly<Record<string, OperationMetadata>>)[operation]
    : null;
  if (!metadata || metadata.binding === 'native') return false;
  const source =
    actor.kind === 'token' && actor.tokenId
      ? readTokenFromAuthority(requireAuthoritySnapshot(owner), actor.tokenId)
      : null;
  return permitsEntry({
    operationId: operation,
    policyOperation: metadata.policyOperation,
    input,
    actor,
    modelRole: null,
    principal: actor.tokenId ?? actor.userId,
    delegated:
      source?.principalRef?.delegation === 'operations' && source.ownerUserId === actor.userId,
    ...(ceremony ? { ceremony } : {}),
  });
}
