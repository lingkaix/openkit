import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type ActorRef,
  ConnectorDigestSchema,
  PolicyActionResourceV1Schema,
  type PolicyDocumentV1,
  responsibleUserIdForActor,
  type ThreadSchema,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest } from '@openkit/protocol/digest';
import type { Actor } from '../auth/identity.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import {
  admittedPolicyWrites,
  isPolicyAdmissionUnavailable,
  readAdmittedPolicyDocument,
} from './admitted-document.js';
import { compiledPolicyDigest } from './compiled-policy.js';
import {
  type AuthorityDataRoot,
  currentAccessTokenActor,
  currentWorkspaceAuthority,
  evaluateProductAuthorization,
  isAuthoritySnapshotUnavailable,
  isCurrentDeploymentAdministrator,
  isCurrentServerPolicyAuthor,
  peopleBehind,
} from './operation-authorizer.js';
import {
  type ActionAuthorityDecision,
  type ActionAuthorityInvalidatingFacts,
  type ActionAuthoritySubjectEvidence,
  type ActionAuthorityTarget,
  evaluateActionAuthorityWithFacts,
  evaluateThreadVisibility,
} from './policy-port.js';
import {
  type ActionConditionRight,
  type ExactExternalActionTarget,
  type HumanCondition,
  selectExternalActionWriteExceptions,
  selectHumanActionConditions,
} from './statements.js';

export type {
  ActionAuthorityDecision,
  ActionAuthorityInvalidatingFacts,
  ActionAuthorityReason,
  ActionAuthoritySubjectEvidence,
  ActionAuthorityTarget,
} from './policy-port.js';

type Thread = import('zod').infer<typeof ThreadSchema>;

/** What the Action conditions and unified Action authority are read from: loaded authority facts and current Policy. */
export interface ActionConditionOwner extends AuthorityDataRoot {
  readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
}

type DirectOrDelegatedCaller = {
  readonly kind: 'direct' | 'delegated';
  readonly actor: Actor;
  readonly actorRef: ActorRef;
  readonly entry?: Exclude<OperationInvocationContext, { kind: 'bootstrap' }> | undefined;
};

type WorkerOrScheduledCaller = {
  readonly kind: 'worker' | 'scheduled';
  readonly actorRef: ActorRef;
  /** Fixed starter / original person for the Task or schedule occurrence. */
  readonly starterUserId: string;
  /** Additional issuer user IDs constraining the originating credential chain, if any. */
  readonly issuerUserIds?: readonly string[] | undefined;
  readonly agentId: string;
  /** Process binding for the Turn or occurrence. */
  readonly processId?: string | undefined;
  /** Whether the Worker's own independent grant covers this Action / binding. */
  readonly workerGrantAllowed: boolean;
  /** Optional schedule occurrence ID when triggered by a schedule. */
  readonly occurrenceId?: string | undefined;
  /** Optional live starter credential check (e.g. session/token); defaults to retained starter eligibility. */
  readonly starterActor?: Actor | undefined;
};

type NonmemberCaller = {
  readonly kind: 'nonmember';
  readonly actorRef: ActorRef;
  readonly shareId?: string | undefined;
  readonly audienceKind: 'named-user' | 'signed-in-user' | 'anonymous-link';
};

/**
 * Caller subject input to the unified Policy decision entry (`evaluateActionAuthority`).
 * Distinguishes direct human, delegated Token/issuer chain, Worker with fixed starter & Worker
 * grant, scheduled occurrence, and nonmember external audience.
 */
export type ActionAuthorityCaller =
  | DirectOrDelegatedCaller
  | WorkerOrScheduledCaller
  | NonmemberCaller;

/** Input to `evaluateActionAuthority` (the single M2 decision entry for M3 and P). */
export interface EvaluateActionAuthorityInput {
  readonly caller: ActionAuthorityCaller;
  readonly target: ActionAuthorityTarget;
  readonly operation: 'action.discover' | 'action.describe' | 'action.read' | 'action.execute';
  readonly now?: Date | undefined;
}

function isWorkerCaller(caller: ActionAuthorityCaller): caller is WorkerOrScheduledCaller {
  return caller.kind === 'worker' || caller.kind === 'scheduled';
}

function mapToConditionRight(
  operation: EvaluateActionAuthorityInput['operation']
): ActionConditionRight {
  if (operation === 'action.describe') return 'action.discover';
  return operation;
}

function subjectEvidenceOf(caller: ActionAuthorityCaller): ActionAuthoritySubjectEvidence {
  if (caller.kind === 'nonmember') {
    const responsible = responsibleUserIdForActor(caller.actorRef);
    return {
      callerKind: 'nonmember',
      actualActor: caller.actorRef,
      responsibleUserId: responsible,
      originalPersonId: responsible,
      issuerUserIds: [],
      credentialKind: 'nonmember',
      sessionId: null,
      tokenId: null,
      isNonmemberAudience: true,
      isWorker: false,
    };
  }
  if (isWorkerCaller(caller)) {
    return {
      callerKind: caller.kind,
      actualActor: caller.actorRef,
      responsibleUserId: caller.starterUserId,
      originalPersonId: caller.starterUserId,
      issuerUserIds: [],
      credentialKind: 'worker-package',
      sessionId:
        caller.starterActor?.kind === 'session' ? (caller.starterActor.sessionId ?? null) : null,
      tokenId: caller.starterActor?.kind === 'token' ? (caller.starterActor.tokenId ?? null) : null,
      isNonmemberAudience: false,
      isWorker: true,
    };
  }
  return {
    callerKind: caller.kind,
    actualActor: caller.actorRef,
    responsibleUserId: caller.actor.userId,
    originalPersonId: caller.actor.userId,
    issuerUserIds: [],
    credentialKind: caller.actor.kind,
    sessionId: caller.actor.kind === 'session' ? (caller.actor.sessionId ?? null) : null,
    tokenId: caller.actor.kind === 'token' ? (caller.actor.tokenId ?? null) : null,
    isNonmemberAudience: false,
    isWorker: false,
  };
}

/** Bind attribution to the credential or fixed starter, never to a supplied display identity. */
function matchesActionPrincipal(
  owner: AuthorityDataRoot,
  caller: DirectOrDelegatedCaller | WorkerOrScheduledCaller
): boolean {
  if (isWorkerCaller(caller)) {
    return (
      responsibleUserIdForActor(caller.actorRef) === caller.starterUserId &&
      (caller.actorRef.kind === 'agent'
        ? caller.agentId === caller.actorRef.id
        : caller.kind === 'scheduled' && caller.actorRef.kind === 'automation') &&
      (!caller.starterActor || caller.starterActor.userId === caller.starterUserId)
    );
  }
  if (caller.actor.kind === 'session' && !caller.actor.sessionId) return false;
  const expected =
    caller.actor.kind === 'token'
      ? currentAccessTokenActor(owner, caller.actor)
      : { kind: 'user' as const, id: caller.actor.userId };
  return (
    caller.actorRef.kind === expected.kind &&
    caller.actorRef.id === expected.id &&
    responsibleUserIdForActor(caller.actorRef) === caller.actor.userId
  );
}

function actionPrincipals(
  owner: AuthorityDataRoot,
  caller: DirectOrDelegatedCaller | WorkerOrScheduledCaller
): string[] {
  if (!isWorkerCaller(caller)) return peopleBehind(owner, caller.actor);
  return [
    ...new Set([
      caller.starterUserId,
      ...(caller.issuerUserIds ?? []),
      ...(caller.starterActor ? peopleBehind(owner, caller.starterActor) : []),
    ]),
  ];
}

/** A retained Worker admission does not carry forward the Workspace access of its issuers. */
function currentActionSubject(
  owner: AuthorityDataRoot,
  caller: DirectOrDelegatedCaller | WorkerOrScheduledCaller,
  workspaceId: string,
  people: readonly string[],
  operations: readonly string[],
  mutating: boolean
): boolean {
  if (!matchesActionPrincipal(owner, caller)) return false;
  if (!isWorkerCaller(caller)) return true; // evaluateProductAuthorization checks the live Token chain.
  for (const id of people) {
    if (id === caller.starterUserId) continue;
    for (const operation of operations) {
      if (
        !currentWorkspaceAuthority(
          owner,
          workspaceId,
          { kind: 'user', id },
          operation,
          true,
          undefined,
          { mutating, dependencyFailure: 'throw' }
        )
      )
        return false;
    }
  }
  return true;
}

function deniedOrdinaryRight(op: string): PolicyDecision {
  return {
    effect: 'deny',
    reasons: [{ code: 'missing-privilege', accessRight: op }],
    trace: {
      requiredAccessRights: [op],
      userClosure: [],
      targetClosure: [],
      policyClasses: [],
      matchedAssociations: [],
      matchedProhibitions: [],
    },
  };
}

function baseInvalidatingFacts(
  input: EvaluateActionAuthorityInput,
  subject: ActionAuthoritySubjectEvidence,
  policyRevision: string | null,
  policyWrites: number | null
): ActionAuthorityInvalidatingFacts {
  return {
    workspaceId: input.target.workspaceId,
    actionOrigin: input.target.origin,
    sourceId: input.target.sourceId,
    sourceScope: input.target.sourceScope ?? null,
    connectionId: input.target.connectionId,
    connectionRevision: input.target.connectionRevision,
    actionId: input.target.actionId,
    actionVersion: input.target.actionVersion,
    effect: input.target.effect,
    operation: input.operation,
    policyRevision,
    policyWrites,
    responsibleUserId: subject.responsibleUserId,
    actualActorId: subject.actualActor.id,
    credentialId: subject.tokenId ?? subject.sessionId,
    accountId: input.target.accountId ?? null,
    credentialVersion: input.target.credentialVersion ?? null,
  };
}

/**
 * Single authority decision entry for Action discovery, description, reads and writes across
 * direct, Worker, delegated, scheduled and nonmember callers.
 *
 * Evaluates current identity, ordinary Workspace rights, Server Policy prohibitions, Workspace
 * Action conditions (`prohibit`, `require_approval`), independent Worker grant, and the exact
 * ENG-SPC-RULES-1227 outside-write exception statement through `policy-port.ts` and
 * `evaluatePolicyKernel`. Never caches an effective grant; fails closed as `unknown` when
 * required authority or Policy facts are unavailable.
 */
export function evaluateActionAuthority(
  owner: ActionConditionOwner,
  input: EvaluateActionAuthorityInput
): ActionAuthorityDecision {
  const now = input.now ?? new Date();
  const conditionRight = mapToConditionRight(input.operation);
  let subject = subjectEvidenceOf(input.caller);

  if (input.caller.kind === 'nonmember') {
    return {
      decision: 'deny',
      reasons: [
        {
          code: 'denied_nonmember_audience',
          message: 'Nonmember external audiences cannot access Workspace Actions.',
        },
      ],
      requiredApprover: null,
      decisionEvidence: {
        policyRevision: null,
        policyWrites: null,
        evaluatedRules: null,
        kernelEffect: 'deny',
        matchedExceptionStatementId: null,
        matchedConditionIds: [],
        subject,
      },
      invalidatingFacts: baseInvalidatingFacts(input, subject, null, null),
      approvalRequirement: null,
      unknownReason: null,
    };
  }

  if (
    (input.operation === 'action.read' && input.target.effect !== 'read') ||
    (input.operation === 'action.execute' && input.target.effect !== 'write')
  ) {
    return {
      decision: 'deny',
      reasons: [
        {
          code: 'denied_effect_operation_mismatch',
          message: 'Action effect does not match the requested operation.',
        },
      ],
      requiredApprover: null,
      decisionEvidence: {
        policyRevision: null,
        policyWrites: null,
        evaluatedRules: null,
        kernelEffect: 'deny',
        matchedExceptionStatementId: null,
        matchedConditionIds: [],
        subject,
      },
      invalidatingFacts: baseInvalidatingFacts(input, subject, null, null),
      approvalRequirement: null,
      unknownReason: null,
    };
  }

  let policyDocument: PolicyDocumentV1;
  let policyRevision: string;
  let policyWrites: number;
  try {
    policyDocument = readAdmittedPolicyDocument(
      owner,
      owner.runtimeConfig.current().openKitConfig.policy?.mediation
    );
    policyRevision = compiledPolicyDigest(policyDocument);
    policyWrites = admittedPolicyWrites(owner);
  } catch (error) {
    const unknownReason = isPolicyAdmissionUnavailable(error)
      ? 'policy_admission_unavailable'
      : 'policy_unreadable';
    return {
      decision: 'unknown',
      reasons: [
        {
          code: 'unknown_policy_unavailable',
          message: 'Current Policy snapshot is unavailable; Action authority cannot be decided.',
        },
      ],
      requiredApprover: null,
      decisionEvidence: {
        policyRevision: null,
        policyWrites: null,
        evaluatedRules: null,
        kernelEffect: null,
        matchedExceptionStatementId: null,
        matchedConditionIds: [],
        subject,
      },
      invalidatingFacts: baseInvalidatingFacts(input, subject, null, null),
      approvalRequirement: null,
      unknownReason,
    };
  }

  const invalidatingFacts = baseInvalidatingFacts(input, subject, policyRevision, policyWrites);
  const isMutating = conditionRight === 'action.execute';
  const workspaceBaselineOp = isMutating ? 'workspace.write' : 'workspace.read';
  const caller = input.caller;
  const responsibleUserId = isWorkerCaller(caller) ? caller.starterUserId : caller.actor.userId;

  const evalOrdinaryRight = (op: string): PolicyDecision => {
    const actor = isWorkerCaller(caller) ? caller.starterActor : caller.actor;
    if (actor) {
      return evaluateProductAuthorization(
        owner,
        actor,
        { kind: 'workspace', workspaceId: input.target.workspaceId },
        op,
        isMutating,
        now
      );
    }
    let captured: PolicyDecision | null = null;
    currentWorkspaceAuthority(
      owner,
      input.target.workspaceId,
      { kind: 'user', id: responsibleUserId },
      op,
      true,
      undefined,
      {
        mutating: isMutating,
        dependencyFailure: 'throw',
        onEvaluation: (ev) => {
          captured = ev.decision;
        },
      }
    );
    return captured ?? deniedOrdinaryRight(op);
  };

  try {
    const { target } = input;
    const member = PolicyActionResourceV1Schema.parse({
      kind: 'action',
      workspaceId: target.workspaceId,
      sourceKind: target.origin === 'light-app' ? 'app' : target.origin,
      ...(target.sourceScope === undefined ? {} : { sourceScope: target.sourceScope }),
      sourceId: target.sourceId,
      memberName: target.actionId,
    });
    if (member.memberName === null) throw new Error('Action use requires an exact member.');
    if (target.origin !== 'light-app') {
      ConnectorDigestSchema.parse(target.connectionId);
      ConnectorDigestSchema.parse(target.actionVersion);
    }
    const evaluatedUserIds = actionPrincipals(owner, caller);
    subject = { ...subject, issuerUserIds: evaluatedUserIds };
    const current = currentActionSubject(
      owner,
      caller,
      input.target.workspaceId,
      evaluatedUserIds,
      [conditionRight, workspaceBaselineOp],
      isMutating
    );
    const actionOrdinaryKernel = current
      ? evalOrdinaryRight(conditionRight)
      : deniedOrdinaryRight(conditionRight);
    const ordinaryKernel =
      actionOrdinaryKernel.effect === 'allow'
        ? evalOrdinaryRight(workspaceBaselineOp)
        : actionOrdinaryKernel;
    const exactExternal =
      input.target.origin === 'light-app'
        ? undefined
        : {
            actionOrigin: input.target.origin,
            connectionId: input.target.connectionId,
            actionId: input.target.actionId,
            actionVersion: input.target.actionVersion,
          };
    const conditions = selectHumanActionConditions({
      document: policyDocument,
      workspaceId: input.target.workspaceId,
      userIds: evaluatedUserIds,
      action: conditionRight,
      member,
      agentId: isWorkerCaller(caller) ? caller.agentId : undefined,
      now: now.getTime(),
    });
    const writeExceptions =
      ordinaryKernel.effect === 'allow' && conditionRight === 'action.execute' && exactExternal
        ? selectExternalActionWriteExceptions({
            document: policyDocument,
            target: { workspaceId: input.target.workspaceId, ...exactExternal },
            userIds: evaluatedUserIds,
            now: now.getTime(),
            authorCurrent: (authorId) =>
              isCurrentServerPolicyAuthor(owner, authorId, now.getTime()),
          })
        : [];
    return evaluateActionAuthorityWithFacts({
      target: input.target,
      operation: input.operation,
      conditionRight,
      subject,
      responsibleUserId,
      processId: isWorkerCaller(caller) ? caller.processId : undefined,
      ordinaryKernel,
      workerGrantAllowed: isWorkerCaller(caller) ? caller.workerGrantAllowed === true : undefined,
      policyDocument,
      policyRevision,
      policyWrites,
      conditions,
      writeExceptions,
      invalidatingFacts,
    });
  } catch (error) {
    const unknownReason = isAuthoritySnapshotUnavailable(error)
      ? 'authority_snapshot_unavailable'
      : isPolicyAdmissionUnavailable(error)
        ? 'policy_admission_unavailable'
        : 'authority_evaluation_unavailable';
    return {
      decision: 'unknown',
      reasons: [
        {
          code: 'unknown_authority_unavailable',
          message: 'Current authority facts are unavailable; Action authority cannot be decided.',
        },
      ],
      requiredApprover: null,
      decisionEvidence: {
        policyRevision,
        policyWrites,
        evaluatedRules: null,
        kernelEffect: null,
        matchedExceptionStatementId: null,
        matchedConditionIds: [],
        subject,
      },
      invalidatingFacts,
      approvalRequirement: null,
      unknownReason,
    };
  }
}

/**
 * Rechecks disclosure authority right before returning a result (separate from execution/settlement).
 * Revocation between execution and disclosure blocks disclosure while preserving settled effects (A-POL-67, A-POL-104).
 */
export function evaluateDisclosureAuthority(
  owner: ActionConditionOwner,
  input: {
    readonly caller: ActionAuthorityCaller;
    readonly workspaceId: string;
    readonly thread?: Thread | undefined;
    readonly workspacePolicy?: unknown;
    /** Set false when the inspected side's Workspace Policy is unreadable; fails closed and withholds Thread identity/title. */
    readonly workspacePolicyReadable?: boolean | undefined;
    readonly personalWorkspaceId?: string | undefined;
    readonly getThread?: ((workspaceId: string, threadId: string) => Thread) | undefined;
    readonly now?: Date | undefined;
  }
): {
  readonly decision: 'allow' | 'deny' | 'unknown';
  readonly reason: string;
} {
  const caller = input.caller;
  if (caller.kind === 'nonmember') {
    return { decision: 'deny', reason: 'nonmember_audience_denied' };
  }
  const now = input.now ?? new Date();
  const userId = isWorkerCaller(caller) ? caller.starterUserId : caller.actor.userId;
  try {
    if (
      (isWorkerCaller(caller) && !caller.workerGrantAllowed) ||
      !currentActionSubject(
        owner,
        caller,
        input.workspaceId,
        actionPrincipals(owner, caller),
        ['workspace.read'],
        false
      )
    ) {
      return { decision: 'deny', reason: 'workspace_disclosure_denied' };
    }
    let wsAllowed: boolean;
    let admin = false;
    const actor = isWorkerCaller(caller) ? caller.starterActor : caller.actor;
    if (actor) {
      wsAllowed =
        evaluateProductAuthorization(
          owner,
          actor,
          { kind: 'workspace', workspaceId: input.workspaceId },
          'workspace.read',
          false,
          now
        ).effect === 'allow';
      admin = isCurrentDeploymentAdministrator(owner, actor, now);
    } else {
      wsAllowed =
        currentWorkspaceAuthority(
          owner,
          input.workspaceId,
          { kind: 'user', id: userId },
          'workspace.read',
          true,
          undefined,
          { mutating: false, dependencyFailure: 'throw' }
        ) !== null;
    }
    if (!wsAllowed) {
      return { decision: 'deny', reason: 'workspace_disclosure_denied' };
    }
    if (input.thread) {
      if (input.workspacePolicyReadable === false) {
        return { decision: 'deny', reason: 'thread_policy_unreadable' };
      }
      const visible = evaluateThreadVisibility({
        thread: input.thread,
        workspaceId: input.workspaceId,
        userId,
        administratorEligible: admin,
        personalWorkspaceId: input.personalWorkspaceId,
        policy: input.workspacePolicy,
        policyReadable: input.workspacePolicyReadable,
        operation: 'thread.read',
        getThread: input.getThread,
      });
      if (!visible) return { decision: 'deny', reason: 'thread_audience_denied' };
    }
    return { decision: 'allow', reason: 'disclosure_allowed' };
  } catch (error) {
    if (isAuthoritySnapshotUnavailable(error) || isPolicyAdmissionUnavailable(error)) {
      return { decision: 'unknown', reason: 'authority_unavailable' };
    }
    return { decision: 'deny', reason: 'disclosure_failed_closed' };
  }
}

/**
 * Finds what people decided about one Action right of this caller in one Workspace.
 *
 * Call it inside an admission, where the authority facts and the admitted Policy are loaded. A
 * condition on a person also binds each Token that this person issued.
 */
export function actionConditions(
  owner: ActionConditionOwner,
  entry: Exclude<OperationInvocationContext, { kind: 'bootstrap' }>,
  workspaceId: string,
  action: ActionConditionRight,
  workerPeople?: readonly string[]
): HumanCondition[] {
  return actionConditionsWithDigests(owner, entry, workspaceId, action, workerPeople).map(
    ({ condition }) => condition
  );
}

/**
 * Returns each active Action condition together with its effective statement digest against the
 * evaluated Policy snapshot (including members of any referenced Policy groups).
 */
export function actionConditionsWithDigests(
  owner: ActionConditionOwner,
  entry: Exclude<OperationInvocationContext, { kind: 'bootstrap' }>,
  workspaceId: string,
  action: ActionConditionRight,
  workerPeople?: readonly string[],
  app?: {
    readonly appId: string;
    readonly actionId: string;
    readonly workerAgentId?: string | undefined;
  }
): { readonly condition: HumanCondition; readonly digest: string }[] {
  // A Worker entry can name its starter. Only admission knows which agent is acting.
  if (
    app &&
    entry.kind === 'worker' &&
    (!app.workerAgentId || !workerPeople?.length || workerPeople.some((id) => !id))
  )
    throw new Error('Worker App authority requires the admitted agent and represented people.');
  const member =
    app &&
    PolicyActionResourceV1Schema.parse({
      kind: 'action',
      workspaceId,
      sourceKind: 'app',
      sourceId: app.appId,
      memberName: app.actionId,
    });
  if (member?.memberName === null) throw new Error('App authority requires an exact member.');
  const document = readAdmittedPolicyDocument(
    owner,
    owner.runtimeConfig.current().openKitConfig.policy?.mediation
  );
  return selectHumanActionConditions({
    document,
    workspaceId,
    action,
    member,
    agentId: entry.kind === 'worker' ? app?.workerAgentId : undefined,
    userIds:
      entry.kind === 'worker'
        ? (workerPeople ?? [responsibleUserIdForActor(entry.actor) ?? ''])
        : peopleBehind(owner, entry.actor),
  }).map((condition) => ({
    condition,
    digest: effectivePolicyStatementDigest(condition, document),
  }));
}

/**
 * Returns active, current-author outside-write approval exception statements matching one exact
 * Workspace, Action version, Connection and individually named people, with their effective digests.
 */
export function externalActionWriteExceptionsWithDigests(
  owner: ActionConditionOwner,
  entry: Exclude<OperationInvocationContext, { kind: 'bootstrap' }>,
  target: ExactExternalActionTarget,
  workerPeople?: readonly string[],
  now = new Date()
): { readonly condition: HumanCondition; readonly digest: string }[] {
  const document = readAdmittedPolicyDocument(
    owner,
    owner.runtimeConfig.current().openKitConfig.policy?.mediation
  );
  const userIds =
    entry.kind === 'worker'
      ? (workerPeople ?? [responsibleUserIdForActor(entry.actor) ?? ''])
      : peopleBehind(owner, entry.actor);
  return selectExternalActionWriteExceptions({
    document,
    target,
    userIds,
    now: now.getTime(),
    authorCurrent: (authorId) => isCurrentServerPolicyAuthor(owner, authorId, now.getTime()),
  }).map((condition) => ({
    condition,
    digest: effectivePolicyStatementDigest(condition, document),
  }));
}
