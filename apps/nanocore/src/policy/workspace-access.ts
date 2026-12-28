import type { ShippedContextPreset } from '@openkit/app-api-schemas';
import {
  expandRestrictedOperations,
  PRODUCT_OPERATION_ACCESS_RIGHTS,
  type ProductOperation,
  parseWorkspacePolicyDocument,
  type WorkspacePolicySubject,
  workspacePolicyRecipient,
} from '@openkit/config-schema';
import {
  type AccessRequest,
  evaluateAccess,
  type PolicyAssignment,
  type PolicyAssociation,
  type PolicyDecision,
  type PolicyElement,
  type PolicyProhibition,
  type PolicyState,
} from '@openkit/policy-kernel';
import {
  type ActorRef,
  AgentIdSchema,
  buildPolicyEvaluatedRules,
  canonicalIdentifierName,
  expandPolicyScopeSubjects,
  type PolicyBindingV1,
  PolicyDelegationV1Schema,
  type PolicyDocumentScopeV1,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  type PolicyEvaluatedRuleRoleV1,
  type PolicyEvaluatedRulesV1,
  type PolicyEvaluatedRuleV1,
  type PolicyGroupV1,
  type PolicyPermissionScopeSubjectV1,
  PolicyPermissionV1Schema,
  PolicyResourceV1Schema,
  PolicySubjectV1Schema,
  policyGroupMemberSet,
  policySubjectMatchesPerson,
  UserIdSchema,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { OPERATION_METADATA } from '@openkit/protocol/operations';
import type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';
import type { z } from 'zod';
import type { OpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { ThreadPolicyActor } from '../auth/identity.js';
import {
  compiledPolicyDocument,
  getValidatedPolicyDocument,
  RETIRED_SWITCH_ALIASES,
} from './compiled-policy.js';
import {
  credentialPresets,
  IDENTITY_OPERATIONS,
  SERVER_FAMILY_OPERATIONS,
  statementAuthorApplies,
  userTokenBaselineOperations,
  WORKSPACE_MEMBER_OPERATIONS,
} from './default-policy.js';

const SERVER_PROHIBITION = 'server-prohibit:';

/**
 * The allowances that Core makes itself from the role or the credential of a person. No Policy
 * statement is behind them.
 */
const CORE_ASSOCIATIONS = [
  'assoc:credential-current',
  'assoc:credential-writable',
  'assoc:invitation-administrator',
  'assoc:invitation-invitee',
  'assoc:user-administrator',
  'assoc:user-authenticated',
  'assoc:user-core-confirmed-login-quarantine',
  'assoc:workspace-active-member',
  'assoc:workspace-administrator',
  'assoc:workspace-deletion-administrator',
  'assoc:workspace-deletion-owner',
  'assoc:workspace-owner-withdraw',
  'assoc:workspace-creator-withdraw',
] as const;
type CoreAssociation = (typeof CORE_ASSOCIATIONS)[number];

interface IndexedKernelRule {
  readonly document: PolicyDocumentScopeV1;
  readonly statement: PolicyDocumentV1['statements'][number];
  readonly sourceDocument: PolicyDocumentV1;
}

interface LazyKernelEvaluatedRule extends IndexedKernelRule {
  readonly role: PolicyEvaluatedRuleRoleV1;
}

interface KernelRuleIndex {
  readonly associations: WeakMap<object, IndexedKernelRule[]>;
  readonly prohibitions: WeakMap<object, IndexedKernelRule[]>;
}

const KERNEL_DIAGNOSTIC_CODES = new Set(['invalid-policy', 'missing-operation', 'invalid-request']);

const kernelEvaluatedRules = new WeakMap<PolicyDecision, readonly LazyKernelEvaluatedRule[]>();

/**
 * Returns the authored Policy statements that contributed to one Kernel decision, computing
 * statement digests lazily only when a caller actually records the decision.
 *
 * Returns `undefined` when `decision` was not produced by `evaluatePolicyKernel` (or depended on an
 * unregistered sub-decision) so callers store `NULL` instead of falsely claiming `[]`.
 */
export function evaluatedRulesOfKernelDecision(
  decision: PolicyDecision
): readonly PolicyEvaluatedRuleV1[] | undefined {
  const recorded = kernelEvaluatedRules.get(decision);
  if (recorded === undefined) return undefined;
  return recorded.map((rule) => ({
    document: rule.document,
    statementId: rule.statement.id,
    digest: effectivePolicyStatementDigest(rule.statement, rule.sourceDocument),
    role: rule.role,
  }));
}

/**
 * Builds bounded `PolicyEvaluatedRulesV1` for storage, returning `undefined` (`NULL`) when `entries`
 * is absent or contains conflicting digests for the same `(document, statementId)` (for example
 * when Policy changed mid-evaluation) so a refusal record is never lost.
 */
export function buildEvaluatedRulesOrUndefined(
  entries: readonly PolicyEvaluatedRuleV1[] | undefined
): PolicyEvaluatedRulesV1 | undefined {
  if (entries === undefined) return undefined;
  const digests = new Map<string, string>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.document, entry.statementId]);
    const existing = digests.get(key);
    if (existing !== undefined && existing !== entry.digest) {
      return undefined;
    }
    digests.set(key, entry.digest);
  }
  return buildPolicyEvaluatedRules(entries);
}

function indexKernelRule(
  bucket: WeakMap<object, IndexedKernelRule[]>,
  entry: object,
  rule: IndexedKernelRule
): void {
  const existing = bucket.get(entry);
  if (!existing) {
    bucket.set(entry, [rule]);
    return;
  }
  if (
    !existing.some(
      (item) =>
        item.document === rule.document &&
        item.statement === rule.statement &&
        item.sourceDocument === rule.sourceDocument
    )
  ) {
    existing.push(rule);
  }
}

function propagateKernelRules(
  source: PolicyDecision,
  combinedEffect: PolicyDecision['effect'],
  into: LazyKernelEvaluatedRule[]
): boolean {
  const rules = kernelEvaluatedRules.get(source);
  if (rules === undefined) return false;
  for (const rule of rules) {
    into.push({
      ...rule,
      role: rule.role === 'decided' && source.effect !== combinedEffect ? 'matched' : rule.role,
    });
  }
  return true;
}

export { WORKSPACE_MEMBER_OPERATIONS };

/** Whether a stored route-group switch closes the given exposure group. */
function switchClosesGroup(switchGroupId: string, exposureGroup: string): boolean {
  return switchGroupId === exposureGroup || RETIRED_SWITCH_ALIASES[switchGroupId] === exposureGroup;
}

/** Existing Goal-domain delegation statement shape consumed by Goal/Task access compilation. */
export type GoalDomainStatement = z.infer<typeof PolicyDelegationV1Schema>;

/** Static Goal boundaries. The Goal owner separately checks current Thread and Turn readability. */
export function validGoalDomain(domain: GoalDomainStatement): boolean {
  const {
    source,
    lifetime: { anchor, uses },
    scope,
  } = domain;
  return (
    domain.author.kind === 'human' &&
    domain.authority.kind === 'human' &&
    domain.author.id === domain.authority.userId &&
    domain.delegate.kind === 'agent' &&
    anchor.owner.kind === 'workspace' &&
    anchor.owner.workspaceId === source.workspaceId &&
    anchor.kind === 'goal' &&
    anchor.id === source.goalId &&
    uses === undefined &&
    scope.subjects.every((subject) => subject.kind === 'agent') &&
    scope.resources.every((resource) => {
      if (resource.kind === 'mcp-tool') return resource.workspaceId === source.workspaceId;
      if (resource.kind !== 'container') return false;
      const { owner, kind, id } = resource.container;
      return (
        owner.kind === 'workspace' &&
        owner.workspaceId === source.workspaceId &&
        ((kind === 'workspace' && id === source.workspaceId) ||
          (kind === 'goal' && id === source.goalId) ||
          kind === 'thread' ||
          kind === 'turn')
      );
    })
  );
}

/** Current facts from the native Goal owner, never from a Task request or retained path. */
interface CurrentGoal {
  readonly goalId: string;
  readonly intentRevision: number;
  /** Inclusive path from the affected card to the current root, checked by the Goal owner. */
  readonly currentCardPath?: readonly string[] | undefined;
}

function admitsGoal(
  domain: GoalDomainStatement,
  current: Partial<CurrentGoal>,
  workspaceId: string | undefined,
  agentId: string,
  operation: string
): boolean {
  if (!PolicyDelegationV1Schema.safeParse(domain).success || !validGoalDomain(domain)) return false;
  const {
    source,
    lifetime: { notAfter },
  } = domain;
  return (
    domain.state === 'active' &&
    source.workspaceId === workspaceId &&
    source.goalId === current.goalId &&
    source.intentRevision === current.intentRevision &&
    (source.rootCardId === null || current.currentCardPath?.includes(source.rootCardId) === true) &&
    (notAfter === undefined || Date.parse(notAfter) > Date.now()) &&
    domain.scope.actions.includes(operation) &&
    domain.scope.subjects.some((subject) => subject.kind === 'agent' && subject.id === agentId)
  );
}

/** Exact finite selectors make disclosure containment decidable without a wildcard language. */
export function policyScopeContains(
  scope: {
    readonly subjects: readonly PolicyPermissionScopeSubjectV1[];
    readonly actions: readonly string[];
    readonly resources: readonly z.infer<typeof PolicyResourceV1Schema>[];
  },
  disclosure: {
    readonly subjects: readonly PolicyPermissionScopeSubjectV1[];
    readonly actions: readonly string[];
    readonly resources: readonly z.infer<typeof PolicyResourceV1Schema>[];
  },
  scopeGroups?: readonly PolicyGroupV1[],
  disclosureGroups?: readonly PolicyGroupV1[]
): boolean {
  const admittedSubjects = new Set(
    expandPolicyScopeSubjects(scope.subjects, scopeGroups).map((value) => policyDigest(value))
  );
  if (
    !expandPolicyScopeSubjects(disclosure.subjects, disclosureGroups).every((value) =>
      admittedSubjects.has(policyDigest(value))
    )
  )
    return false;
  return (['actions', 'resources'] as const).every((key) => {
    const admitted = new Set(scope[key].map((value) => policyDigest(value)));
    return disclosure[key].every((value) => admitted.has(policyDigest(value)));
  });
}

/** Trusted native input after current Goal-domain read and exact scheduler admission readback. */
export interface GoalTaskAccessInput extends Partial<CurrentGoal> {
  /** Current Goal and intent revision are mandatory unless the Task owner proves a standalone Task. */
  readonly domain: GoalDomainStatement | null;
  /** Existing Goal class stays mandatory unless the native Task owner proves no Goal. */
  readonly goalRequired?: boolean;
  /** Current native delegated exceptions; allows extend and prohibitions narrow the Task association. */
  readonly permissions?: readonly z.infer<typeof PolicyPermissionV1Schema>[];
  /** Actual agent principal, actor and process restored by the Worker lineage owner. */
  readonly subject: z.infer<typeof PolicySubjectV1Schema>;
  /** Current Goal accountability owner; this can differ from the approving statement author. */
  readonly responsibleHumanId: string;
  /** Only explicit Policy resources from the exact retained Task request. */
  readonly resources: readonly z.infer<typeof PolicyResourceV1Schema>[];
  readonly operation: string;
  readonly resource: z.infer<typeof PolicyResourceV1Schema>;
  /** Existing current human/credential admission remains independently mandatory. */
  readonly humanKernel: PolicyDecision;
}

/** Current Kernel result and non-retained scope/revision projections for the native caller. */
export interface GoalTaskAccessResult {
  readonly kernel: PolicyDecision;
  /** Native refusal destination only; it supplies no authority or permission to dispatch. */
  readonly escalation?: {
    readonly kind: 'coordinator';
    readonly workspaceId: string;
    readonly goalId: string;
    readonly agentId: string;
  };
  /** Scope membership only; this is not permission or evidence that no prohibition exists. */
  readonly inGoalEnvelope: boolean;
  /** Include in existing currentness checks; do not create another retained revision owner. */
  readonly authorizationRevision: string;
  /** The selected positive exception, absent when original Task resources suffice. */
  readonly permission?: z.infer<typeof PolicyPermissionV1Schema>;
}

/**
 * Projects native Task selectors and their optional Goal envelope into existing NGAC classes.
 * Linked Tasks require both associations; standalone Tasks retain their Task class and human Kernel.
 * Current domain/credential/lifecycle and Task identity reads stay with their existing owners.
 * Current delegated allows extend only the Task class; delegated prohibitions narrow it.
 * The approved Goal and human Kernel stay mandatory.
 */
export function evaluateGoalTaskAccess(input: GoalTaskAccessInput): GoalTaskAccessResult {
  const subject = PolicySubjectV1Schema.parse(input.subject);
  const resource = PolicyResourceV1Schema.parse(input.resource);
  const resources = input.resources.map((value) => PolicyResourceV1Schema.parse(value));
  const domain = input.domain;
  const responsibleHumanId = UserIdSchema.parse(input.responsibleHumanId);
  const resourceDigest = policyDigest(resource);
  const goalRequired = input.goalRequired !== false;
  const inGoalEnvelope = Boolean(
    goalRequired &&
      domain !== null &&
      subject.principal.kind === 'agent' &&
      subject.onBehalfOf === null &&
      subject.actor.kind === 'agent' &&
      subject.actor.id === subject.principal.id &&
      subject.responsibleHumanId === responsibleHumanId &&
      admitsGoal(
        domain,
        input,
        subject.process?.workspaceId,
        subject.principal.id,
        input.operation
      ) &&
      domain.scope.resources.some((value) => policyDigest(value) === resourceDigest)
  );
  const standaloneSubject =
    !goalRequired &&
    domain === null &&
    subject.principal.kind === 'agent' &&
    subject.actor.kind === 'agent' &&
    subject.actor.id === subject.principal.id &&
    subject.responsibleHumanId === responsibleHumanId &&
    subject.onBehalfOf === responsibleHumanId &&
    subject.process !== null;
  const selectedByTask =
    (goalRequired || standaloneSubject) &&
    resources.some((value) => policyDigest(value) === resourceDigest);
  const exceptions =
    !domain || !inGoalEnvelope
      ? []
      : (input.permissions ?? []).flatMap((value) => {
          const candidate = PolicyPermissionV1Schema.parse(value);
          return candidate.state === 'active' &&
            (candidate.effect === 'allow' || candidate.effect === 'prohibit') &&
            candidate.grant.kind === 'ordinary' &&
            candidate.author.kind === 'agent' &&
            candidate.author.id === domain.delegate.id &&
            candidate.authority.kind === 'delegation' &&
            candidate.authority.statement.id === domain.id &&
            candidate.authority.statement.digest === policyDigest(domain) &&
            policyScopeContains(domain.scope, candidate.scope) &&
            candidate.scope.subjects.some(
              (value) => policyDigest(value) === policyDigest(subject.principal)
            ) &&
            candidate.scope.actions.includes(input.operation) &&
            candidate.scope.resources.some((value) => policyDigest(value) === resourceDigest)
            ? [candidate]
            : [];
        });
  const prohibitions = exceptions.filter((candidate) => candidate.effect === 'prohibit');
  const permission = selectedByTask
    ? undefined
    : exceptions.find((candidate) => candidate.effect === 'allow');
  const kernel = evaluatePolicyKernel({
    operation: input.operation,
    goal: {
      user: `${subject.principal.kind}:${subject.principal.id}`,
      ...(subject.process ? { process: subject.process.turnId } : {}),
      inGoalEnvelope,
      goalRequired,
      selectedByTask: selectedByTask || Boolean(permission),
      humanKernel: input.humanKernel,
      prohibitions: prohibitions.map((statement) => ({ id: statement.id })),
    },
  });
  return {
    kernel,
    inGoalEnvelope,
    ...(domain &&
    inGoalEnvelope &&
    !selectedByTask &&
    !permission &&
    input.humanKernel.effect === 'allow' &&
    kernel.effect === 'deny' &&
    kernel.reasons.length > 0 &&
    kernel.reasons.every(({ code }) => code === 'missing-privilege')
      ? {
          escalation: {
            kind: 'coordinator' as const,
            workspaceId: domain.source.workspaceId,
            goalId: domain.source.goalId,
            agentId: domain.delegate.id,
          },
        }
      : {}),
    ...(permission ? { permission } : {}),
    authorizationRevision: policyDigest({
      domain: domain ? { id: domain.id, digest: policyDigest(domain) } : null,
      subject,
      responsibleHumanId,
      goalRequired,
      ...(goalRequired
        ? {
            goalId: input.goalId ?? null,
            intentRevision: input.intentRevision ?? null,
            currentCardPath: input.currentCardPath ?? null,
          }
        : {}),
      resources,
      permission: permission ? { id: permission.id, digest: policyDigest(permission) } : null,
      ...(prohibitions.length > 0
        ? {
            prohibitions: prohibitions.map((statement) => ({
              id: statement.id,
              digest: policyDigest(statement),
            })),
          }
        : {}),
      operation: input.operation,
      resource,
      humanKernel: input.humanKernel,
    }),
  };
}

/** Exact primary target; an explicit User id selects administrative inspection, while self omits it. */
export type ProductAccessTarget =
  | {
      readonly kind: 'user';
      readonly userId?: string;
      readonly active?: boolean;
      readonly memory?: 'read' | 'create';
    }
  | {
      readonly kind: 'invitation';
      readonly invitationId: string;
      readonly inviteeUserId: string | null;
    }
  | { readonly kind: 'server'; readonly family?: string | undefined }
  | {
      readonly kind: 'workspace';
      readonly workspaceId: string;
      readonly active: boolean;
      readonly membership: 'owner' | 'member' | null;
      readonly vaultCreatorId?: string | null;
      readonly deletionAccess?: {
        readonly eligible: boolean;
        readonly owner: boolean;
        readonly pending: boolean;
      };
    };

type ExposureGraphFacts = {
  readonly exposure: { readonly group: string; readonly document: PolicyDocumentV1 };
};

/** Immutable current correction facts supplied by the configuration effect owner. */
export interface WorkerGitReadMaintenanceFacts {
  readonly responsibleUserId: string;
  readonly agentId: string;
  readonly networkGrantId: string;
  readonly host: string;
  readonly port: number;
  readonly protocol: string;
  readonly repositoryPath: string;
  readonly binaries: readonly string[];
  readonly now: Date;
}

type ThreadGraphFacts = {
  readonly thread: {
    readonly actor: ThreadPolicyActor;
    readonly administrator: boolean;
    readonly visibility: 'workspace' | 'private';
    readonly privateOwnerUserId?: string | undefined;
    readonly personalWorkspaceId?: string | undefined;
    readonly workspaceId: string;
    readonly policy: unknown;
    readonly resource: {
      readonly family: 'thread';
      readonly id: string;
      /** Current native parent chain, nearest first; never supplied by a request payload. */
      readonly ancestors?: readonly string[];
    };
    readonly operation: string;
    /** Current exact human Tool conditions selected by the native MCP owner; restrictions only. */
    readonly toolProhibitions?: readonly string[];
  };
};

function matchesThreadPolicySubject(
  subject: WorkspacePolicySubject,
  actor: ThreadPolicyActor
): boolean {
  if (subject.kind === 'group') return false;
  return (
    subject.kind === actor.kind &&
    subject.userId === actor.userId &&
    (subject.kind !== 'agent' || (actor.kind === 'agent' && subject.agentId === actor.agentId))
  );
}

function requiredClasses(
  user: string,
  operation: string,
  right: string | null,
  facts: readonly (readonly [string, boolean])[],
  matchingOwner = true
) {
  const target = 'requested-target';
  const state: PolicyState = {
    elements: [
      ...(matchingOwner ? [{ id: user, kind: 'user' as const }] : []),
      { id: target, kind: 'object' },
      ...facts.flatMap(([name]) => [
        { id: `${name}:subject`, kind: 'userAttribute' as const },
        { id: `${name}:target`, kind: 'objectAttribute' as const },
        { id: `${name}:required`, kind: 'policyClass' as const },
      ]),
    ],
    assignments: facts.flatMap(([name]) => [
      ...(matchingOwner ? [{ child: user, parent: `${name}:subject` }] : []),
      { child: `${name}:subject`, parent: `${name}:required` },
      { child: target, parent: `${name}:target` },
      { child: `${name}:target`, parent: `${name}:required` },
    ]),
    operations: right ? [{ id: operation, accessRights: [right] }] : [],
    associations: facts.flatMap(([name, admitted]) =>
      admitted && right
        ? [
            {
              id: `${name}:current`,
              userAttribute: `${name}:subject`,
              targetAttribute: `${name}:target`,
              accessRights: [right],
            },
          ]
        : []
    ),
  };
  return {
    policy: state,
    request: { user, target, operation },
  };
}

/** Input for evaluating an Action (read/write/discover) through the NGAC Policy Kernel. */
export interface ActionPolicyKernelFacts {
  readonly workspaceId: string;
  readonly userId: string;
  /** Mapped execution process ID when called by a Worker or scheduled run. */
  readonly processId?: string | undefined;
  readonly operation: 'action.discover' | 'action.read' | 'action.execute';
  readonly origin: 'light-app' | 'mcp' | 'connector';
  readonly connectionId: string;
  readonly actionId: string;
  readonly actionVersion: string;
  readonly effect: 'read' | 'write';
  /** Primary ordinary baseline Kernel decision (membership, Server Policy, credential, issuer chain). */
  readonly ordinaryKernel: PolicyDecision;
  /** Independent Worker grant check when executing as a Worker; omitted for direct human calls. */
  readonly workerGrantAllowed?: boolean | undefined;
  /** Admitted Server Policy document supplying matched conditions and exceptions. */
  readonly policyDocument: PolicyDocumentV1;
  /** Active human Action conditions (`prohibit` / `require_approval`) matching this call. */
  readonly conditions: readonly z.infer<typeof PolicyPermissionV1Schema>[];
  /** Active outside-write exception statements (`allow`) matching this exact call and current author. */
  readonly writeExceptions: readonly z.infer<typeof PolicyPermissionV1Schema>[];
}

/** Evaluates the shared projection once; native callers retain admission and fact ownership. */
export function evaluatePolicyKernel(
  input:
    | {
        readonly ceilings: readonly (readonly [string, boolean])[];
        readonly principal: string;
        readonly operation: ProductOperation;
      }
    | ProductPolicyInput
    | ThreadGraphFacts
    | { readonly actionExecution: ActionPolicyKernelFacts }
    | {
        readonly binding: {
          readonly principal: ActorRef & { readonly kind: 'integration' };
          readonly principalOwnerUserId: string;
          readonly token: Readonly<
            Pick<OpenKitAccessTokenRecord, 'tokenId' | 'ownerUserId' | 'scope' | 'workspaceIds'>
          >;
        } | null;
        readonly operation: string;
        /** Verified effect-owner classifications; public discovery keeps its canonical definition. */
        readonly native?: { readonly workspaceScoped: boolean; readonly mutating: boolean };
        readonly target: ProductAccessTarget;
        readonly userKernel: PolicyDecision;
        /** Complete verified credential sequence, immediate issuer through its terminal human. */
        readonly issuerChain:
          | readonly {
              readonly principal: ActorRef;
              readonly active: boolean;
              readonly kernel: PolicyDecision;
            }[]
          | null;
      }
    | {
        readonly operation: string;
        /** Current native scope classifications; neither flag grants an effect. */
        readonly goal:
          | {
              readonly user: string;
              readonly process?: string;
              readonly inGoalEnvelope: boolean;
              /** False only for a canonically classified standalone Task. */
              readonly goalRequired?: boolean;
              readonly selectedByTask: boolean;
              readonly humanKernel: PolicyDecision;
              /** Exact delegated restriction identifiers selected by the owning Goal/Task adapter. */
              readonly prohibitions?: readonly { readonly id: string }[];
            }
          | (CurrentGoal & {
              /** Current prepared admission has no Worker process or effect credential yet. */
              readonly domain: GoalDomainStatement | null;
              readonly workspaceId: string;
              readonly agentId: string;
              readonly resources: readonly z.infer<typeof PolicyResourceV1Schema>[];
              readonly humanKernel: PolicyDecision;
            });
      }
    | {
        readonly subject: Pick<z.infer<typeof PolicySubjectV1Schema>, 'principal' | 'process'> &
          Partial<Pick<z.infer<typeof PolicySubjectV1Schema>, 'responsibleHumanId'>>;
        readonly operation: string;
        readonly resource: z.infer<typeof PolicyResourceV1Schema>;
        /** Already current agent declaration; this scope grants no initiating-human authority. */
        readonly domain: {
          readonly id: string;
          readonly scope: Omit<PolicyBindingV1['scope'], 'resources'> & {
            readonly resources: readonly z.infer<typeof PolicyResourceV1Schema>[];
          };
        } | null;
        readonly policy?: Omit<NonNullable<ProductPolicyInput['policy']>, 'subject'>;
      }
    | {
        readonly subject: Pick<z.infer<typeof PolicySubjectV1Schema>, 'principal' | 'process'>;
        readonly operation: 'administration.configuration.apply';
        readonly maintenance: {
          readonly document: unknown;
          readonly facts: WorkerGitReadMaintenanceFacts;
          readonly authorCurrent: (userId: string) => boolean;
        };
        readonly policy?: Omit<NonNullable<ProductPolicyInput['policy']>, 'subject'>;
      }
): PolicyDecision {
  if ('goal' in input && input.goal.humanKernel.effect === 'deny') return input.goal.humanKernel;
  const { policy, request, ruleIndex } = compilePolicyGraphInternal(input);
  // Assign unique slot IDs per association/prohibition object during evaluation so two authored
  // statements with colliding external IDs (e.g. a Workspace statement named `server-prohibit:x`)
  // can never be conflated; restore exact external IDs on the returned decision trace/reasons.
  const slottedPolicy: PolicyState = {
    ...policy,
    associations: policy.associations.map((entry, index) => ({ ...entry, id: String(index) })),
    ...(policy.prohibitions
      ? {
          prohibitions: policy.prohibitions.map((entry, index) => ({
            ...entry,
            id: String(index),
          })),
        }
      : {}),
  };
  const rawDecision = evaluateAccess(slottedPolicy, request!);
  const externalAssociationId = (slot: string): string => {
    const index = Number(slot);
    return Number.isInteger(index) && index >= 0 && index < policy.associations.length
      ? policy.associations[index]!.id
      : slot;
  };
  const externalProhibitionId = (slot: string): string => {
    const index = Number(slot);
    return policy.prohibitions &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < policy.prohibitions.length
      ? policy.prohibitions[index]!.id
      : slot;
  };
  const decision: PolicyDecision = {
    effect: rawDecision.effect,
    reasons: rawDecision.reasons.map((reason) =>
      reason.code === 'restriction'
        ? { ...reason, prohibitionId: externalProhibitionId(reason.prohibitionId) }
        : reason.code === 'association-grant'
          ? { ...reason, associationId: externalAssociationId(reason.associationId) }
          : reason
    ),
    trace: {
      ...rawDecision.trace,
      matchedAssociations: rawDecision.trace.matchedAssociations.map(externalAssociationId),
      matchedProhibitions: rawDecision.trace.matchedProhibitions.map(externalProhibitionId),
    },
  };
  const isDiagnostic = rawDecision.reasons.some((reason) =>
    KERNEL_DIAGNOSTIC_CODES.has(reason.code)
  );
  const evaluated: LazyKernelEvaluatedRule[] = [];
  if (!isDiagnostic) {
    for (const slot of rawDecision.trace.matchedProhibitions) {
      const entry = policy.prohibitions?.[Number(slot)];
      for (const rule of (entry ? ruleIndex.prohibitions.get(entry) : undefined) ?? []) {
        evaluated.push({
          ...rule,
          role: decision.effect === 'deny' ? 'decided' : 'matched',
        });
      }
    }
    for (const slot of rawDecision.trace.matchedAssociations) {
      const entry = policy.associations[Number(slot)];
      for (const rule of (entry ? ruleIndex.associations.get(entry) : undefined) ?? []) {
        evaluated.push({
          ...rule,
          role: decision.effect === 'allow' ? 'decided' : 'matched',
        });
      }
    }
  }
  let complete = !isDiagnostic;
  if ('actionExecution' in input) {
    if (!propagateKernelRules(input.actionExecution.ordinaryKernel, decision.effect, evaluated)) {
      complete = false;
    }
  }
  if ('goal' in input) {
    if (!propagateKernelRules(input.goal.humanKernel, decision.effect, evaluated)) {
      complete = false;
    }
  }
  if ('issuerChain' in input) {
    if (!propagateKernelRules(input.userKernel, decision.effect, evaluated)) {
      complete = false;
    }
    for (const issuer of input.issuerChain ?? []) {
      if (!propagateKernelRules(issuer.kernel, decision.effect, evaluated)) {
        complete = false;
      }
    }
  }
  if (complete) {
    kernelEvaluatedRules.set(decision, evaluated);
  }
  return decision;
}

/** The Kernel's one reading of Thread-container scope: active statements naming each Thread, in order. */
export function selectThreadBoundaries(
  document: PolicyDocumentV1,
  threadIds: readonly string[]
): {
  readonly id: string;
  readonly statements: PolicyDocumentV1['statements'];
  /** Only a managed-boundary statement makes the Thread a managed resource. */
  readonly managed: boolean;
}[] {
  return threadIds.map((id) => {
    const statements = document.statements.filter(
      (statement) =>
        statement.state === 'active' &&
        statement.scope.resources.some(
          (resource) =>
            resource.kind === 'container' &&
            resource.container.kind === 'thread' &&
            resource.container.id === id
        )
    );
    return {
      id,
      statements,
      managed: statements.some((statement) => statement.kind === 'managed-boundary'),
    };
  });
}

/**
 * Pure synchronous projection of current primary, agent-domain and Goal/Task facts.
 * All classes constrain the same subject and target. Processes are mappings, never principals.
 */
export function compilePolicyGraph(input: ExposureGraphFacts): { policy: PolicyState };
export function compilePolicyGraph(input: Parameters<typeof evaluatePolicyKernel>[0]): {
  policy: PolicyState;
  request: AccessRequest;
  /** Current verified credential attribution; never a native grant or lifecycle receipt. */
  principal?: (ActorRef & { readonly kind: 'integration' }) | null;
  onBehalfOfUserId?: string | null;
};
export function compilePolicyGraph(
  input: Parameters<typeof evaluatePolicyKernel>[0] | ExposureGraphFacts
): {
  policy: PolicyState;
  request?: AccessRequest;
  principal?: (ActorRef & { readonly kind: 'integration' }) | null;
  onBehalfOfUserId?: string | null;
} {
  const { ruleIndex: _ruleIndex, ...compiled } = compilePolicyGraphInternal(input);
  return compiled;
}

function compilePolicyGraphInternal(
  input: Parameters<typeof evaluatePolicyKernel>[0] | ExposureGraphFacts
): {
  policy: PolicyState;
  request?: AccessRequest;
  principal?: (ActorRef & { readonly kind: 'integration' }) | null;
  onBehalfOfUserId?: string | null;
  ruleIndex: KernelRuleIndex;
} {
  const ruleIndex: KernelRuleIndex = {
    associations: new WeakMap(),
    prohibitions: new WeakMap(),
  };
  if ('ceilings' in input)
    return {
      ...requiredClasses(
        input.principal,
        input.operation,
        PRODUCT_OPERATION_ACCESS_RIGHTS[input.operation],
        input.ceilings
      ),
      ruleIndex,
    };
  if ('actionExecution' in input) {
    const facts = input.actionExecution;
    const user = `user:${facts.userId}`;
    const target = `object:action:${facts.workspaceId}:${facts.origin}:${facts.connectionId}:${facts.actionId}:${facts.actionVersion}`;
    const subject = 'ua:action-subject';
    const ordinaryGranted = 'ua:action-ordinary-granted';
    const objects = 'oa:action-target';
    const policyClass = 'pc:action-authority';
    const accessRights: string[] = ['ar:ordinary'];
    const elements: PolicyElement[] = [
      { id: user, kind: 'user' },
      { id: subject, kind: 'userAttribute' },
      { id: ordinaryGranted, kind: 'userAttribute' },
      { id: target, kind: 'object' },
      { id: objects, kind: 'objectAttribute' },
      { id: policyClass, kind: 'policyClass' },
    ];
    const assignments: PolicyAssignment[] = [
      { child: user, parent: subject },
      { child: subject, parent: policyClass },
      { child: ordinaryGranted, parent: policyClass },
      ...(facts.ordinaryKernel.effect === 'allow'
        ? [{ child: user, parent: ordinaryGranted }]
        : []),
      { child: target, parent: objects },
      { child: objects, parent: policyClass },
    ];
    const associations: PolicyAssociation[] = [
      {
        id: 'assoc:action-ordinary-rights',
        userAttribute: ordinaryGranted,
        targetAttribute: objects,
        accessRights: ['ar:ordinary'],
      },
    ];
    if (facts.workerGrantAllowed !== undefined) {
      accessRights.push('ar:worker-grant');
      const workerGranted = 'ua:action-worker-granted';
      elements.push({ id: workerGranted, kind: 'userAttribute' });
      assignments.push(
        { child: workerGranted, parent: policyClass },
        ...(facts.workerGrantAllowed ? [{ child: user, parent: workerGranted }] : [])
      );
      associations.push({
        id: 'assoc:action-worker-grant',
        userAttribute: workerGranted,
        targetAttribute: objects,
        accessRights: ['ar:worker-grant'],
      });
    }
    const approvalConditions = facts.conditions.filter((c) => c.effect === 'require_approval');
    if (approvalConditions.length > 0) {
      // Explicit require_approval conditions remain stronger than any outside-write exception.
      accessRights.push('ar:no-approval-condition');
    }
    const requiresExternalWriteApprovalByDefault =
      facts.operation === 'action.execute' &&
      facts.effect === 'write' &&
      facts.origin !== 'light-app';
    if (requiresExternalWriteApprovalByDefault) {
      const writeDefaultRight = 'ar:external-write-exception';
      accessRights.push(writeDefaultRight);
      for (const exception of facts.writeExceptions) {
        const ua = `ua:action-write-exception:${exception.id}`;
        elements.push({ id: ua, kind: 'userAttribute' });
        assignments.push({ child: user, parent: ua }, { child: ua, parent: policyClass });
        const assoc = {
          id: `action-write-exception:${exception.id}`,
          userAttribute: ua,
          targetAttribute: objects,
          accessRights: [writeDefaultRight],
        };
        associations.push(assoc);
        ruleIndex.associations.set(assoc, [
          {
            document: 'server',
            statement: exception,
            sourceDocument: facts.policyDocument,
          },
        ]);
      }
    }
    const prohibitions: PolicyProhibition[] = [];
    for (const condition of facts.conditions) {
      if (condition.effect !== 'prohibit') continue;
      const prohibition = {
        id: `action-prohibit:${condition.id}`,
        kind: 'user' as const,
        subject: user,
        accessRights: ['ar:ordinary'],
        range: { type: 'disjunctive' as const, include: [objects] },
      };
      prohibitions.push(prohibition);
      ruleIndex.prohibitions.set(prohibition, [
        {
          document: 'server',
          statement: condition,
          sourceDocument: facts.policyDocument,
        },
      ]);
    }
    return {
      policy: {
        elements,
        assignments,
        associations,
        operations: [{ id: facts.operation, accessRights }],
        ...(facts.processId ? { processUsers: [{ process: facts.processId, user }] } : {}),
        ...(prohibitions.length > 0 ? { prohibitions } : {}),
      },
      request: {
        user,
        ...(facts.processId ? { process: facts.processId } : {}),
        operation: facts.operation,
        target,
      },
      ruleIndex,
    };
  }
  if ('thread' in input) {
    const facts = input.thread;

    // Reparse at the bridge boundary: corrupt or unsupported mandatory facts cannot become unmanaged.
    const document = parseWorkspacePolicyDocument(facts.workspaceId, facts.policy);
    const ancestors = facts.resource.ancestors ?? [];
    const boundaries = selectThreadBoundaries(document, [facts.resource.id, ...ancestors]);
    const user = `user:${facts.actor.userId}`;
    const target = `object:${JSON.stringify(facts.resource)}`;
    const subject = 'ua:thread-subject';
    const baseline = 'ua:thread-shared';
    const privateOwner = 'ua:thread-private-owner';
    const administrator = 'ua:thread-administrator';
    const objects = 'oa:workspace-resource';
    const baselineClass = 'pc:thread-audience';
    const operations = WORKSPACE_MEMBER_OPERATIONS.map(
      (operation) => [operation, PRODUCT_OPERATION_ACCESS_RIGHTS[operation]] as const
    );
    const policy: PolicyState = {
      elements: [
        { id: user, kind: 'user' },
        { id: subject, kind: 'userAttribute' },
        { id: baseline, kind: 'userAttribute' },
        { id: privateOwner, kind: 'userAttribute' },
        { id: administrator, kind: 'userAttribute' },
        { id: target, kind: 'object' },
        { id: objects, kind: 'objectAttribute' },
        { id: baselineClass, kind: 'policyClass' },
      ],
      assignments: [
        { child: user, parent: subject },
        { child: subject, parent: baselineClass },
        ...(facts.visibility === 'workspace' ? [{ child: user, parent: baseline }] : []),
        ...(facts.visibility === 'private' && facts.privateOwnerUserId === facts.actor.userId
          ? [{ child: user, parent: privateOwner }]
          : []),
        ...(facts.administrator ? [{ child: user, parent: administrator }] : []),
        { child: privateOwner, parent: baselineClass },
        { child: administrator, parent: baselineClass },
        { child: baseline, parent: baselineClass },
        { child: target, parent: objects },
        { child: objects, parent: baselineClass },
      ],
      associations: [baseline, privateOwner, administrator].map((attribute) => ({
        id: `assoc:${attribute}`,
        userAttribute: attribute,
        targetAttribute: objects,
        accessRights: operations.map(([, right]) => right),
      })),
      operations: operations.map(([id, right]) => ({ id, accessRights: [right] })),
      ...(facts.actor.kind === 'agent'
        ? { processUsers: [{ process: facts.actor.processId, user }] }
        : {}),
    };
    if (facts.personalWorkspaceId !== undefined) {
      const personalClass = 'pc:personal-workspace-audience';
      const personalObjects = 'oa:personal-workspace';
      const personalOwner = 'ua:personal-workspace-owner';
      const personalAdministrator = 'ua:personal-workspace-administrator';
      policy.elements = [
        ...policy.elements,
        { id: personalClass, kind: 'policyClass' },
        { id: personalObjects, kind: 'objectAttribute' },
        { id: personalOwner, kind: 'userAttribute' },
        { id: personalAdministrator, kind: 'userAttribute' },
      ];
      policy.assignments = [
        ...policy.assignments,
        { child: subject, parent: personalClass },
        { child: target, parent: personalObjects },
        { child: personalObjects, parent: personalClass },
        { child: personalOwner, parent: personalClass },
        { child: personalAdministrator, parent: personalClass },
        ...(facts.workspaceId === facts.personalWorkspaceId
          ? [{ child: user, parent: personalOwner }]
          : []),
        ...(facts.administrator ? [{ child: user, parent: personalAdministrator }] : []),
      ];
      policy.associations = [
        ...policy.associations,
        ...[personalOwner, personalAdministrator].map((attribute) => ({
          id: `assoc:${attribute}`,
          userAttribute: attribute,
          targetAttribute: personalObjects,
          accessRights: operations.map(([, right]) => right),
        })),
      ];
    }
    const ancestorAttribute = (id: string) => `oa:thread:${id}`;
    policy.elements = [
      ...policy.elements,
      ...ancestors.map((id) => ({ id: ancestorAttribute(id), kind: 'objectAttribute' as const })),
    ];
    policy.assignments = [
      ...policy.assignments,
      ...ancestors.map((id, index) => ({
        child: index === 0 ? target : ancestorAttribute(ancestors[index - 1]!),
        parent: ancestorAttribute(id),
      })),
      ...(ancestors.length
        ? [{ child: ancestorAttribute(ancestors.at(-1)!), parent: objects }]
        : []),
    ];
    for (const [boundaryIndex, boundary] of boundaries.entries()) {
      if (!boundary.managed) continue;
      const suffix = boundaryIndex === 0 ? '' : `:${boundary.id}`;
      const managed = {
        grants: boundary.statements.flatMap((statement) =>
          statement.kind === 'permission' && statement.effect === 'allow'
            ? [
                {
                  statement,
                  subject: workspacePolicyRecipient(statement)!,
                  operations: statement.scope.actions,
                },
              ]
            : []
        ),
        prohibitions: boundary.statements.flatMap((statement) =>
          statement.kind === 'permission' && statement.effect === 'prohibit'
            ? [
                {
                  statement,
                  subject: workspacePolicyRecipient(statement)!,
                  operations: expandRestrictedOperations(statement.scope.actions),
                },
              ]
            : []
        ),
      };
      const resourceClass = `pc:managed-resource${suffix}`;
      const resourceObjects = `oa:managed-resource${suffix}`;
      const elements = [
        ...policy.elements,
        { id: resourceClass, kind: 'policyClass' as const },
        { id: resourceObjects, kind: 'objectAttribute' as const },
      ];
      const assignments = [
        ...policy.assignments,
        {
          child: boundaryIndex === 0 ? target : ancestorAttribute(boundary.id),
          parent: resourceObjects,
        },
        { child: resourceObjects, parent: resourceClass },
      ];
      const associations = [...policy.associations];
      for (const [index, grant] of managed.grants.entries()) {
        const attribute = `ua:resource-allocation${suffix}:${index}`;
        const associationId = `assoc:resource-allocation${suffix}:${index}`;
        elements.push({ id: attribute, kind: 'userAttribute' });
        assignments.push({ child: attribute, parent: resourceClass });
        if (matchesThreadPolicySubject(grant.subject, facts.actor))
          assignments.push({ child: user, parent: attribute });
        const association = {
          id: associationId,
          userAttribute: attribute,
          targetAttribute: resourceObjects,
          accessRights: grant.operations.map(
            (operation) =>
              PRODUCT_OPERATION_ACCESS_RIGHTS[
                operation as keyof typeof PRODUCT_OPERATION_ACCESS_RIGHTS
              ]
          ),
        };
        associations.push(association);
        indexKernelRule(ruleIndex.associations, association, {
          document: 'workspace',
          statement: grant.statement,
          sourceDocument: document,
        });
      }
      policy.elements = elements;
      policy.assignments = assignments;
      policy.associations = associations;
      policy.prohibitions = [
        ...(policy.prohibitions ?? []),
        ...managed.prohibitions.flatMap((prohibition, index) => {
          // A User or Group restriction follows that User's mapped processes; an Agent restriction stays exact.
          const restrictUser =
            (prohibition.subject.kind === 'user' &&
              prohibition.subject.userId === facts.actor.userId) ||
            (prohibition.subject.kind === 'group' &&
              policyGroupMemberSet(document.groups, prohibition.subject.groupId).has(
                facts.actor.userId
              ));
          if (!restrictUser && !matchesThreadPolicySubject(prohibition.subject, facts.actor))
            return [];
          const prohibitionId = `prohibition:resource${suffix}:${index}`;
          const entry = {
            id: prohibitionId,
            kind: restrictUser ? ('user' as const) : ('process' as const),
            subject: restrictUser
              ? user
              : facts.actor.kind === 'agent'
                ? facts.actor.processId
                : user,
            accessRights: prohibition.operations.map(
              (operation) =>
                PRODUCT_OPERATION_ACCESS_RIGHTS[
                  operation as keyof typeof PRODUCT_OPERATION_ACCESS_RIGHTS
                ]
            ),
            range: { type: 'disjunctive' as const, include: [resourceObjects] },
          };
          indexKernelRule(ruleIndex.prohibitions, entry, {
            document: 'workspace',
            statement: prohibition.statement,
            sourceDocument: document,
          });
          return [entry];
        }),
      ];
    }
    policy.prohibitions = [
      ...(policy.prohibitions ?? []),
      ...(facts.toolProhibitions ?? []).map((id) => ({
        id: `prohibition:mcp-tool:${id}`,
        kind: facts.actor.kind === 'agent' ? ('process' as const) : ('user' as const),
        subject: facts.actor.kind === 'agent' ? facts.actor.processId : user,
        accessRights: [PRODUCT_OPERATION_ACCESS_RIGHTS['tool.use']],
        range: { type: 'disjunctive' as const, include: [objects] },
      })),
    ];
    return {
      policy,
      request: {
        user,
        ...(facts.actor.kind === 'agent' ? { process: facts.actor.processId } : {}),
        target,
        operation: facts.operation,
      },
      ruleIndex,
    };
  }
  if ('exposure' in input) {
    const { group, document } = input.exposure;
    if (!group.trim()) throw new Error('Operation exposure group is unavailable.');
    const subject = 'ua:current-subject';
    const target = `object:route-group:${group}`;
    const objects = `oa:route-group:${group}`;
    const policyClass = 'pc:exposure';
    // Resource availability has no requester (for example a public route-group switch check).
    // Its unbound UA is an actual-requester join point, never an implicit wildcard.
    // This parameterized class supplies no Actor, access request or allow association.
    const prohibitions = document.statements
      .filter(
        (statement) =>
          statement.kind === 'permission' &&
          statement.state === 'active' &&
          statement.effect === 'prohibit' &&
          statement.scope.resources.some(
            (resource) =>
              resource.kind === 'container' &&
              resource.container.kind === 'route-group-switch' &&
              switchClosesGroup(resource.container.id, group)
          )
      )
      .map((statement) => {
        const entry = {
          id: statement.id,
          kind: 'userAttribute' as const,
          subject,
          accessRights: Object.values(PRODUCT_OPERATION_ACCESS_RIGHTS),
          range: { type: 'disjunctive' as const, include: [objects] },
        };
        indexKernelRule(ruleIndex.prohibitions, entry, {
          document: 'server',
          statement,
          sourceDocument: document,
        });
        return entry;
      });
    return {
      policy: {
        elements: [
          { id: subject, kind: 'userAttribute' },
          { id: target, kind: 'object' },
          { id: objects, kind: 'objectAttribute' },
          { id: policyClass, kind: 'policyClass' },
        ],
        assignments: [
          { child: subject, parent: policyClass },
          { child: target, parent: objects },
          { child: objects, parent: policyClass },
        ],
        associations: [],
        operations: [],
        prohibitions,
      },
      ruleIndex,
    };
  }
  if ('goal' in input) {
    const native = input.goal;
    const domain = 'domain' in native ? native.domain : null;
    const agentId = 'agentId' in native ? AgentIdSchema.parse(native.agentId) : null;
    const preparedResources =
      'resources' in native
        ? native.resources.map((value) => PolicyResourceV1Schema.parse(value))
        : [];
    const goal =
      'user' in native
        ? native
        : {
            user: `agent:${agentId}`,
            process: undefined,
            goalRequired: true,
            inGoalEnvelope: Boolean(
              domain &&
                agentId &&
                admitsGoal(domain, native, native.workspaceId, agentId, input.operation)
            ),
            selectedByTask: Boolean(
              domain &&
                preparedResources.every((resource) =>
                  domain.scope.resources.some(
                    (value) => policyDigest(value) === policyDigest(resource)
                  )
                )
            ),
            humanKernel: native.humanKernel,
          };
    const goalProhibitions = 'user' in native ? (native.prohibitions ?? []) : [];
    const operation = Object.hasOwn(PRODUCT_OPERATION_ACCESS_RIGHTS, input.operation)
      ? (input.operation as ProductOperation)
      : null;
    const accessRights = operation ? [PRODUCT_OPERATION_ACCESS_RIGHTS[operation]] : [];
    const user = goal.user;
    const classes =
      goal.goalRequired === false
        ? (['goal-task'] as const)
        : (['goal-envelope', 'goal-task'] as const);
    const policy: PolicyState = {
      elements: [
        { id: user, kind: 'user' },
        { id: 'goal-request', kind: 'object' },
        ...classes.flatMap((id) => [
          { id: `ua:${id}`, kind: 'userAttribute' as const },
          { id: `oa:${id}`, kind: 'objectAttribute' as const },
          { id: `pc:${id}`, kind: 'policyClass' as const },
        ]),
      ],
      assignments: classes.flatMap((id) => [
        { child: user, parent: `ua:${id}` },
        { child: `ua:${id}`, parent: `pc:${id}` },
        { child: 'goal-request', parent: `oa:${id}` },
        { child: `oa:${id}`, parent: `pc:${id}` },
      ]),
      operations: operation ? [{ id: operation, accessRights }] : [],
      associations: classes
        .filter((id) => (id === 'goal-envelope' ? goal.inGoalEnvelope : goal.selectedByTask))
        .map((id) => ({
          id,
          userAttribute: `ua:${id}`,
          targetAttribute: `oa:${id}`,
          accessRights,
        })),
      ...(accessRights.length > 0 && goalProhibitions.length > 0
        ? {
            prohibitions: goalProhibitions.map((prohibition) => ({
              id: prohibition.id,
              kind: 'user' as const,
              subject: user,
              accessRights,
              range: { type: 'disjunctive' as const, include: ['oa:goal-task'] },
            })),
          }
        : {}),
      ...(goal.process ? { processUsers: [{ process: goal.process, user }] } : {}),
    };
    return {
      policy,
      request: {
        operation: input.operation,
        target: 'goal-request',
        user,
        ...(goal.process ? { process: goal.process } : {}),
      },
      ruleIndex,
    };
  }
  if ('issuerChain' in input) {
    const binding = input.binding;
    const matchingOwner =
      !!binding &&
      binding.principal.kind === 'integration' &&
      binding.principal.id.length > 0 &&
      binding.token.tokenId.length > 0 &&
      binding.principalOwnerUserId.length > 0 &&
      binding.principalOwnerUserId === binding.token.ownerUserId;
    const candidate = Object.hasOwn(OPERATION_METADATA, input.operation)
      ? OPERATION_METADATA[input.operation as keyof typeof OPERATION_METADATA]
      : null;
    const definition = candidate && candidate.binding !== 'native' ? candidate : null;
    const right = input.native
      ? Object.hasOwn(PRODUCT_OPERATION_ACCESS_RIGHTS, input.operation)
        ? PRODUCT_OPERATION_ACCESS_RIGHTS[input.operation as ProductOperation]
        : null
      : definition
        ? PRODUCT_OPERATION_ACCESS_RIGHTS[definition.policyOperation]
        : null;
    const workspaceScoped =
      input.native?.workspaceScoped ??
      (definition?.scope.kind === 'body-workspace' ||
        definition?.scope.kind === 'opaque-child-workspace' ||
        definition?.scope.kind === 'actor-quick-chat-workspace');
    const preset = binding ? credentialPresets[binding.token.scope] : undefined;
    const delegatedTarget =
      input.target.kind === 'workspace'
        ? workspaceScoped &&
          (preset?.workspaces === 'current' ||
            (preset?.workspaces === 'listed' &&
              binding?.token.workspaceIds.includes(input.target.workspaceId) === true))
        : preset?.workspaces === 'current' &&
          (input.target.kind === 'user' || input.target.kind === 'invitation');
    const chain = input.issuerChain;
    const terminal = chain?.at(-1);
    const facts: readonly (readonly [string, boolean])[] = [
      ['binding', matchingOwner],
      [
        'registered-operation',
        (input.native !== undefined || definition !== null) && right !== null,
      ],
      ['current-user', input.userKernel.effect === 'allow'],
      [
        'scope',
        delegatedTarget &&
          (preset?.writable === true || (input.native?.mutating ?? definition?.mutating) === false),
      ],
      // The credential owner and its terminal issuer are distinct identities; both remain bounded.
      ['complete-issuers', !!chain?.length && terminal?.principal.kind === 'user'],
      ...(chain ?? []).map(
        (issuer, index) =>
          [`issuer:${index}`, issuer.active && issuer.kernel.effect === 'allow'] as const
      ),
    ];
    // NGAC user-kind is the actual Integration, never a substituted human principal.
    const user = `integration:${binding?.principal.id ?? ''}`;
    return {
      ...requiredClasses(user, input.operation, right, facts, matchingOwner),
      principal: binding?.principal ?? null,
      onBehalfOfUserId: matchingOwner ? binding!.principalOwnerUserId : null,
      ruleIndex,
    };
  }
  const primary = 'facts' in input ? input : null;
  const principal =
    'facts' in input
      ? (input.policy?.subject.principal ?? { kind: 'human', id: input.facts.userId })
      : input.subject.principal;
  const process =
    'facts' in input ? (input.policy?.subject.process ?? null) : input.subject.process;
  const scope = primary?.target;
  const family = scope?.kind === 'server' ? (scope.family ?? 'administration') : undefined;
  const user = `${principal.kind === 'human' ? 'user' : 'agent'}:${principal.id}`;
  const target = primary
    ? scope?.kind === 'server'
      ? `object:server:${family}`
      : `object:${JSON.stringify([
          primary.target.kind,
          primary.target.kind === 'workspace'
            ? primary.target.workspaceId
            : primary.target.kind === 'invitation'
              ? primary.target.invitationId
              : primary.target.kind === 'user'
                ? (primary.target.userId ?? primary.facts.userId)
                : 'server',
        ])}`
    : 'object:target';
  const scopeKind = scope?.kind ?? ('maintenance' in input ? 'server' : 'agent-grant');
  const policyClass = `pc:${scopeKind}`;
  const objects = `oa:${scopeKind}-resource`;
  const subject = 'ua:current-subject';
  const right = (operation: string) =>
    Object.hasOwn(PRODUCT_OPERATION_ACCESS_RIGHTS, operation)
      ? PRODUCT_OPERATION_ACCESS_RIGHTS[operation as ProductOperation]
      : operation;
  const policy: PolicyState = {
    elements: [
      { id: user, kind: 'user' },
      { id: target, kind: 'object' },
      { id: subject, kind: 'userAttribute' },
      { id: objects, kind: 'objectAttribute' },
      { id: policyClass, kind: 'policyClass' },
    ],
    assignments: [
      { child: user, parent: subject },
      { child: subject, parent: policyClass },
      { child: target, parent: objects },
      { child: objects, parent: policyClass },
    ],
    associations: [],
    operations: primary
      ? IDENTITY_OPERATIONS.map((id) => ({ id, accessRights: [right(id)] }))
      : [{ id: input.operation, accessRights: [right(input.operation)] }],
  };
  if (primary) {
    const { facts, target: current } = primary;
    const member = `ua:${current.kind}-member`;
    const administrator = `ua:${current.kind}-administrator`;
    const credentialClass = 'pc:credential';
    const credentialObjects = 'oa:credential-resource';
    const authenticated = 'ua:credential-current';
    const writable = 'ua:credential-writable';
    policy.elements = [
      ...policy.elements,
      ...[member, administrator, authenticated, writable].map((id) => ({
        id,
        kind: 'userAttribute' as const,
      })),
      { id: credentialObjects, kind: 'objectAttribute' },
      { id: credentialClass, kind: 'policyClass' },
    ];
    policy.assignments = [
      ...policy.assignments,
      { child: subject, parent: credentialClass },
      { child: member, parent: policyClass },
      { child: administrator, parent: policyClass },
      { child: target, parent: credentialObjects },
      { child: credentialObjects, parent: credentialClass },
      { child: authenticated, parent: credentialClass },
      { child: writable, parent: credentialClass },
    ];
    const bind = (
      attribute: string,
      operations: readonly ProductOperation[],
      // An allowance that an administrator wrote is behind the second name.
      id:
        | CoreAssociation
        | 'assoc:workspace-delegated-refresh'
        | `assoc:server-administrator:${string}`
    ) => {
      policy.assignments = [...policy.assignments, { child: user, parent: attribute }];
      policy.associations = [
        ...policy.associations,
        {
          id,
          userAttribute: attribute,
          targetAttribute: objects,
          accessRights: operations.map(right),
        },
      ];
    };
    // Primary human facts apply to the human directly or to a verified direct-Task Worker acting
    // on behalf of that exact human (never when onBehalfOf is null, keeping uninitiated agents denied).
    const directTaskWorker =
      principal.kind === 'agent' &&
      primary.policy?.subject.credentialKind === 'worker-package' &&
      primary.policy.subject.onBehalfOf === facts.userId &&
      primary.policy.subject.responsibleHumanId === facts.userId &&
      primary.policy.subject.actor.kind === 'agent' &&
      primary.policy.subject.actor.id === principal.id &&
      primary.policy.subject.actor.responsibleUserId === facts.userId &&
      process !== null;
    if (
      facts.activeUser &&
      facts.userId &&
      ((principal.kind === 'human' && principal.id === facts.userId) || directTaskWorker)
    ) {
      if (current.kind === 'workspace') {
        if (current.deletionAccess) {
          const { eligible, owner, pending } = current.deletionAccess;
          if (eligible) {
            const rights = pending
              ? (['workspace.read', 'workspace.lifecycle'] as const)
              : (['workspace.lifecycle'] as const);
            if (owner) bind(member, rights, 'assoc:workspace-deletion-owner');
            if (facts.administrator)
              bind(administrator, rights, 'assoc:workspace-deletion-administrator');
          }
        } else if (current.active && current.workspaceId) {
          if (current.membership)
            bind(member, WORKSPACE_MEMBER_OPERATIONS, 'assoc:workspace-active-member');
          // A-IDN-21: Workspace ownership grants withdrawal of Workspace secrets and grants only.
          if (current.membership === 'owner')
            bind(member, ['vault.withdraw'], 'assoc:workspace-owner-withdraw');
          if (current.membership && current.vaultCreatorId === facts.userId)
            bind(member, ['vault.withdraw'], 'assoc:workspace-creator-withdraw');
          // #604: an administrator-authored Workspace allowance extends exactly this member.
          if (current.membership && primary.delegatedRefresh?.allows(facts.userId))
            bind(member, ['vault.delegate-refresh'], 'assoc:workspace-delegated-refresh');
          if (facts.administrator)
            bind(administrator, IDENTITY_OPERATIONS, 'assoc:workspace-administrator');
        }
      } else if (current.kind === 'invitation') {
        if (current.inviteeUserId !== null) {
          if (
            current.inviteeUserId === facts.userId &&
            (facts.credential.kind === 'local' ||
              facts.credential.kind === 'session' ||
              facts.credential.kind === 'retained-author' ||
              facts.credential.scope === 'user')
          )
            bind(member, ['invitation.respond'], 'assoc:invitation-invitee');
          if (facts.administrator)
            bind(administrator, ['invitation.respond'], 'assoc:invitation-administrator');
        }
      } else if (current.kind === 'user' && current.active !== false) {
        if (
          current.userId === undefined &&
          (facts.credential.kind === 'local' ||
            facts.credential.kind === 'session' ||
            facts.credential.kind === 'retained-author' ||
            facts.credential.scope === 'user')
        )
          bind(
            member,
            facts.credential.scope === 'user'
              ? userTokenBaselineOperations(current.memory)
              : IDENTITY_OPERATIONS,
            'assoc:user-authenticated'
          );
        if (facts.administrator) {
          const rights =
            current.userId !== undefined && current.userId !== facts.userId
              ? IDENTITY_OPERATIONS.filter(
                  (operation) =>
                    !operation.startsWith('vault.') ||
                    operation === 'vault.read' ||
                    operation === 'vault.withdraw'
                )
              : IDENTITY_OPERATIONS;
          bind(administrator, rights, 'assoc:user-administrator');
        }
        const failure = facts.coreConfirmedLoginQuarantine;
        if (
          facts.credential.kind === 'worker-package' &&
          failure?.operation === 'vault.login-quarantine' &&
          failure.failureClass === 'invalid-grant' &&
          current.userId === failure.ownerUserId &&
          failure.referenceId.length > 0 &&
          failure.grantId.length > 0 &&
          Number.isSafeInteger(failure.materialVersion) &&
          failure.materialVersion > 0 &&
          input.operation === 'vault.admin' &&
          primary.mutating
        )
          bind(member, ['vault.admin'], 'assoc:user-core-confirmed-login-quarantine');
      } else if (facts.administrator && family && Object.hasOwn(SERVER_FAMILY_OPERATIONS, family)) {
        bind(
          administrator,
          SERVER_FAMILY_OPERATIONS[family as keyof typeof SERVER_FAMILY_OPERATIONS],
          `assoc:server-administrator:${family}`
        );
      }
    }
    if (
      facts.credential.current &&
      (current.kind !== 'workspace' || facts.credential.workspaceBound || facts.administrator)
    ) {
      policy.assignments = [...policy.assignments, { child: user, parent: authenticated }];
      if (!facts.credential.readOnly)
        policy.assignments = [...policy.assignments, { child: user, parent: writable }];
    }
    const credentialRights = IDENTITY_OPERATIONS.map(right);
    // The catalog's mutation posture remains mandatory, including for administrators.
    policy.associations = [
      ...policy.associations,
      ...(!primary.mutating
        ? [
            {
              id: 'assoc:credential-current' satisfies CoreAssociation,
              userAttribute: authenticated,
              targetAttribute: credentialObjects,
              accessRights: credentialRights,
            },
          ]
        : []),
      {
        id: 'assoc:credential-writable' satisfies CoreAssociation,
        userAttribute: writable,
        targetAttribute: credentialObjects,
        accessRights: credentialRights,
      },
    ];
  }

  // #604: delivery also requires a current allowance naming this human, for administrators too;
  // their baseline right only authors and revalidates the allowance.
  if (primary?.delegatedRefresh && input.operation === 'vault.delegate-refresh') {
    const refreshClass = 'pc:delegated-refresh';
    const refreshObjects = 'oa:delegated-refresh-resource';
    policy.elements = [
      ...policy.elements,
      { id: refreshClass, kind: 'policyClass' },
      { id: refreshObjects, kind: 'objectAttribute' },
    ];
    policy.assignments = [
      ...policy.assignments,
      { child: subject, parent: refreshClass },
      { child: target, parent: refreshObjects },
      { child: refreshObjects, parent: refreshClass },
    ];
    if (
      principal.kind === 'human' &&
      principal.id === primary.facts.userId &&
      primary.delegatedRefresh.allows(primary.facts.userId)
    )
      policy.associations = [
        ...policy.associations,
        {
          id: 'assoc:delegated-refresh-allowance',
          userAttribute: subject,
          targetAttribute: refreshObjects,
          accessRights: [right(input.operation)],
        },
      ];
  }

  if (primary?.context) {
    const context = primary.context;
    const contextClass = 'pc:context';
    const contextObjects = 'oa:context-resource';
    policy.elements = [
      ...policy.elements,
      { id: contextClass, kind: 'policyClass' },
      { id: contextObjects, kind: 'objectAttribute' },
    ];
    policy.assignments = [
      ...policy.assignments,
      { child: subject, parent: contextClass },
      { child: target, parent: contextObjects },
      { child: contextObjects, parent: contextClass },
    ];
    const resolved =
      context.conversationId.length > 0 &&
      primary.target.kind === 'workspace' &&
      ((context.preset === 'owner-direct' && context.privateOwnerUserId === primary.facts.userId) ||
        (context.preset === 'workspace-members' &&
          context.privateOwnerUserId === null &&
          primary.target.membership !== null));
    // Template authorship is not a wildcard requester. The original primary/credential classes
    // still authorize this exact requester. No autonomous association without trusted trigger facts.
    const matchedContextStatements =
      resolved && !context.shipped
        ? context.document.statements.filter(
            (statement) =>
              statement.kind === 'permission' &&
              statement.state === 'active' &&
              statement.effect === 'allow' &&
              statementAuthorApplies(statement, context.authorCurrent) &&
              (statement.lifetime.notAfter === undefined ||
                Date.parse(statement.lifetime.notAfter) > context.now) &&
              statement.scope.resources.some(
                (resource) =>
                  resource.kind === 'container' &&
                  resource.container.kind === 'context-preset' &&
                  resource.container.id === context.preset
              )
          )
        : [];
    const enabled = resolved && (context.shipped || matchedContextStatements.length > 0);
    if (enabled) {
      const associationId = `assoc:context:${context.preset}`;
      const contextAssociation = {
        id: associationId,
        userAttribute: subject,
        targetAttribute: contextObjects,
        accessRights: [right(input.operation)],
      };
      policy.associations = [...policy.associations, contextAssociation];
      for (const statement of matchedContextStatements) {
        indexKernelRule(ruleIndex.associations, contextAssociation, {
          document: 'server',
          statement,
          sourceDocument: context.document,
        });
      }
    }
  }

  // Canonical resource attributes let the Kernel, not string-prefix matching, apply containment.
  const attributes = new Set<string>();
  const resourceAttribute = (resource: z.infer<typeof PolicyResourceV1Schema>): string => {
    const id = `oa:resource:${canonicalIdentifierName(resource)}`;
    if (attributes.has(id)) return id;
    attributes.add(id);
    policy.elements = [...policy.elements, { id, kind: 'objectAttribute' }];
    let parent: z.infer<typeof PolicyResourceV1Schema> | null;
    if (resource.kind !== 'container') {
      parent = {
        kind: 'container',
        container: {
          owner: { kind: 'workspace', workspaceId: resource.workspaceId },
          kind: 'workspace',
          id: resource.workspaceId,
        },
      };
    } else {
      const { owner, kind, id: containerId } = resource.container;
      parent =
        owner.kind === 'workspace' && (kind !== 'workspace' || containerId !== owner.workspaceId)
          ? { kind: 'container', container: { owner, kind: 'workspace', id: owner.workspaceId } }
          : owner.kind === 'user' && (kind !== 'user' || containerId !== owner.userId)
            ? { kind: 'container', container: { owner, kind: 'user', id: owner.userId } }
            : owner.kind !== 'server' || kind !== 'server' || containerId !== 'server'
              ? {
                  kind: 'container',
                  container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
                }
              : null;
    }
    const parentId = parent ? resourceAttribute(parent) : policyClass;
    policy.assignments = [...policy.assignments, { child: id, parent: parentId }];
    return id;
  };
  const resource: z.infer<typeof PolicyResourceV1Schema> =
    'maintenance' in input
      ? {
          kind: 'container',
          container: {
            owner: { kind: 'server' },
            kind: 'agent',
            id: input.maintenance.facts.agentId,
          },
        }
      : 'resource' in input
        ? input.resource
        : input.target.kind === 'workspace'
          ? {
              kind: 'container',
              container: {
                owner: { kind: 'workspace', workspaceId: input.target.workspaceId },
                kind: 'workspace',
                id: input.target.workspaceId,
              },
            }
          : input.target.kind === 'user'
            ? {
                kind: 'container',
                container: {
                  owner: { kind: 'user', userId: input.target.userId ?? input.facts.userId },
                  kind: 'user',
                  id: input.target.userId ?? input.facts.userId,
                },
              }
            : {
                kind: 'container',
                container: {
                  owner: { kind: 'server' },
                  kind: input.target.kind,
                  id: input.target.kind === 'invitation' ? input.target.invitationId : 'server',
                },
              };
  const selectedResource = resourceAttribute(resource);
  policy.assignments = [...policy.assignments, { child: target, parent: selectedResource }];
  const processId = process
    ? `process:${JSON.stringify([process.workspaceId, process.threadId, process.turnId])}`
    : undefined;
  if (processId) policy.processUsers = [{ process: processId, user }];
  if ('domain' in input) {
    const { domain } = input;
    if (
      domain &&
      domain.scope.subjects.some(
        (selector) => canonicalIdentifierName(selector) === canonicalIdentifierName(principal)
      )
    )
      policy.associations = domain.scope.resources.map((selected, index) => ({
        id: `${domain.id}:${index}`,
        userAttribute: subject,
        targetAttribute: resourceAttribute(selected),
        accessRights: domain.scope.actions.map(right),
      }));
  }
  if ('maintenance' in input) {
    const { facts, authorCurrent } = input.maintenance;
    const cachedDoc = getValidatedPolicyDocument(input.maintenance.document)?.document;
    const parsed = cachedDoc
      ? ({ success: true, data: cachedDoc } as const)
      : PolicyDocumentV1Schema.safeParse(input.maintenance.document);
    const candidates = parsed.success
      ? parsed.data.statements.filter((statement) => {
          if (
            statement.kind !== 'permission' ||
            statement.grant.kind !== 'worker-git-read-maintenance'
          )
            return false;
          const recipient = statement.scope.subjects[0];
          const selected = statement.scope.resources[0];
          return (
            statement.scope.subjects.length === 1 &&
            recipient?.kind === 'human' &&
            recipient.id === facts.responsibleUserId &&
            statement.scope.resources.length === 1 &&
            selected?.kind === 'container' &&
            selected.container.owner.kind === 'server' &&
            selected.container.kind === 'agent' &&
            selected.container.id === facts.agentId &&
            statement.grant.networkGrantId === facts.networkGrantId
          );
        })
      : [];
    const statement = candidates.length === 1 ? candidates[0] : null;
    const grant =
      statement?.kind === 'permission' && statement.grant.kind === 'worker-git-read-maintenance'
        ? statement.grant
        : null;
    const now = facts.now.getTime();
    const allowed =
      principal.kind === 'human' &&
      principal.id === facts.responsibleUserId &&
      statement?.kind === 'permission' &&
      grant !== null &&
      statement.state === 'active' &&
      statement.effect === 'allow' &&
      statement.authority.kind === 'human' &&
      statement.author.kind === 'human' &&
      statement.author.id === statement.authority.userId &&
      (authorCurrent ? statementAuthorApplies(statement, authorCurrent) : false) &&
      statement.scope.actions.length === 1 &&
      statement.scope.actions[0] === 'administration.configuration.apply' &&
      statement.lifetime.anchor.owner.kind === 'server' &&
      statement.lifetime.anchor.kind === 'agent' &&
      statement.lifetime.anchor.id === facts.agentId &&
      statement.lifetime.uses === undefined &&
      statement.lifetime.notAfter !== undefined &&
      Number.isFinite(now) &&
      Date.parse(grant.validFrom) <= now &&
      now < Date.parse(statement.lifetime.notAfter) &&
      grant.host === facts.host &&
      grant.port === facts.port &&
      grant.protocol === facts.protocol &&
      grant.repositoryPaths.includes(facts.repositoryPath) &&
      facts.binaries.length > 0 &&
      facts.binaries.every((binary) => grant.binaries.includes(binary));
    if (allowed) {
      const maintenanceAssociation = {
        id: statement.id,
        userAttribute: subject,
        targetAttribute: objects,
        accessRights: [right(input.operation)],
      };
      policy.associations = [maintenanceAssociation];
      if (parsed.success) {
        indexKernelRule(ruleIndex.associations, maintenanceAssociation, {
          document: 'server',
          statement,
          sourceDocument: parsed.data,
        });
      }
    }
  }
  const prohibitions: NonNullable<PolicyState['prohibitions']>[number][] = policy.prohibitions
    ? [...policy.prohibitions]
    : [];
  if (input.policy) {
    const policyDocumentScope = input.policy.documentScope;
    for (const statement of input.policy.document.statements) {
      if (
        statement.kind !== 'permission' ||
        statement.state !== 'active' ||
        statement.effect !== 'prohibit'
      )
        continue;
      const lifetime = statement.lifetime;
      if (
        lifetime.anchor.kind !== 'quarantine' &&
        (statement.author.kind !== 'human' ||
          !statementAuthorApplies(statement, input.policy.authorCurrent) ||
          !input.policy.anchorCurrent(lifetime.anchor) ||
          (lifetime.notAfter !== undefined && Date.parse(lifetime.notAfter) <= input.policy.now))
      )
        continue;
      const responsibleHumanId = primary
        ? primary.facts.userId
        : 'subject' in input && 'responsibleHumanId' in input.subject
          ? input.subject.responsibleHumanId
          : undefined;
      for (const selector of statement.scope.subjects) {
        const selectedProcess =
          selector.kind === 'process' &&
          process !== null &&
          selector.workspaceId === process.workspaceId &&
          selector.threadId === process.threadId &&
          selector.turnId === process.turnId;
        const selectedHuman =
          principal.kind === 'human' &&
          policySubjectMatchesPerson(selector, principal.id, input.policy.document.groups);
        const selectedHumanForAgent =
          principal.kind === 'agent' &&
          responsibleHumanId !== undefined &&
          policySubjectMatchesPerson(selector, responsibleHumanId, input.policy.document.groups);
        if (
          !selectedProcess &&
          !selectedHuman &&
          !selectedHumanForAgent &&
          canonicalIdentifierName(selector) !== canonicalIdentifierName(principal)
        )
          continue;
        const prohibitionEntry = {
          id: statement.id,
          kind: selectedProcess ? ('process' as const) : ('user' as const),
          subject: selectedProcess ? processId! : user,
          accessRights: expandRestrictedOperations(statement.scope.actions).map(right),
          range: {
            type: 'disjunctive' as const,
            include: statement.scope.resources.map(resourceAttribute),
          },
        };
        indexKernelRule(ruleIndex.prohibitions, prohibitionEntry, {
          document: policyDocumentScope,
          statement,
          sourceDocument: input.policy.document,
        });
        prohibitions.push(prohibitionEntry);
      }
    }
  }
  if (primary?.serverPolicy) {
    const compiledServer = compiledPolicyDocument(primary.serverPolicy.document);
    const matchingServerProhibitions =
      compiledServer.serverUserProhibitionsByOperation.get(input.operation) ?? [];
    for (const compiled of matchingServerProhibitions) {
      if (compiled.notAfterMs !== null && compiled.notAfterMs <= primary.serverPolicy.now) continue;
      const { statement } = compiled;
      if (
        !statement.scope.subjects.some((selector) =>
          policySubjectMatchesPerson(
            selector,
            primary.facts.userId,
            primary.serverPolicy!.document.groups
          )
        )
      )
        continue;
      const prohibitionId = `${SERVER_PROHIBITION}${statement.id}`;
      const serverProhibitionEntry = {
        id: prohibitionId,
        kind: 'user' as const,
        subject: user,
        accessRights: compiled.expandedOperations.map(right),
        range: {
          type: 'disjunctive' as const,
          include: statement.scope.resources.map(resourceAttribute),
        },
      };
      indexKernelRule(ruleIndex.prohibitions, serverProhibitionEntry, {
        document: 'server',
        statement,
        sourceDocument: primary.serverPolicy.document,
      });
      prohibitions.push(serverProhibitionEntry);
    }
  }
  if (prohibitions.length > 0) {
    policy.prohibitions = prohibitions;
  }
  return {
    policy,
    request: {
      user,
      target,
      operation: input.operation,
      ...(processId ? { process: processId } : {}),
    },
    ruleIndex,
  };
}

/** Current native human facts for the shared compiler and mandatory Kernel. */
export interface ProductPolicyInput {
  readonly facts: {
    readonly userId: string;
    readonly activeUser: boolean;
    readonly administrator: boolean;
    /** Core-only exact failure correlation; authored Policy and operation input cannot supply it. */
    readonly coreConfirmedLoginQuarantine?: {
      readonly operation: 'vault.login-quarantine';
      readonly ownerUserId: string;
      readonly referenceId: string;
      readonly grantId: string;
      readonly materialVersion: number;
      readonly failureClass: 'invalid-grant';
    };
    readonly credential: {
      readonly current: boolean;
      readonly scope?: OpenKitAccessTokenScope | undefined;
      readonly workspaceBound: boolean;
      readonly readOnly: boolean;
      readonly kind: 'local' | 'session' | 'token' | 'retained-author' | 'worker-package';
    };
  };
  readonly target: ProductAccessTarget;
  readonly operation: string;
  readonly mutating: boolean;
  /** Current native conversation and admitted fixed-template activation; never model input. */
  readonly context?: {
    readonly preset: ShippedContextPreset;
    readonly conversationId: string;
    readonly privateOwnerUserId: string | null;
    readonly document: PolicyDocumentV1;
    /** The shipped presets decide, because nobody has written a Policy yet. */
    readonly shipped: boolean;
    readonly now: number;
    readonly authorCurrent: (userId: string) => boolean;
  };
  /**
   * Current admitted `vault.delegate-refresh` allowances (#604), read by the Vault delivery owner.
   * Presence makes delivery require an allowance naming each evaluated human; never model input.
   */
  readonly delegatedRefresh?: { readonly allows: (userId: string) => boolean };
  /** Admitted Server Policy restrictions applied to the person and every credential or agent acting for them (A-POL-36..39). */
  readonly serverPolicy?: {
    readonly document: PolicyDocumentV1;
    readonly now: number;
  };
  /** Already admitted Policy and exact current subject, supplied by the native fact owner. */
  readonly policy?: {
    readonly document: PolicyDocumentV1;
    /** Authored Policy document that supplied `document`. */
    readonly documentScope: PolicyDocumentScopeV1;
    readonly subject: z.infer<typeof PolicySubjectV1Schema>;
    readonly now: number;
    readonly authorCurrent: (userId: string) => boolean;
    readonly anchorCurrent: (anchor: PolicyBindingV1['lifetime']['anchor']) => boolean;
  };
}

/**
 * Whether one active person with an active owned personal Workspace could complete the full public
 * Policy-change path under `serverPolicy` once they hold an administrator credential.
 *
 * Shared by Policy-change lockout prevention (`preparePolicyConfiguration`) and `user.disable`.
 */
export function canPersonChangePolicy(input: {
  readonly userId: string;
  readonly personalWorkspaceId: string;
  readonly serverPolicy: { readonly document: PolicyDocumentV1; readonly now: number };
}): boolean {
  const facts = {
    userId: input.userId,
    activeUser: true,
    administrator: true,
    credential: {
      kind: 'session' as const,
      current: true,
      workspaceBound: true,
      readOnly: false,
    },
  };
  const personalWorkspace = {
    kind: 'workspace' as const,
    workspaceId: input.personalWorkspaceId,
    active: true,
    membership: 'owner' as const,
  };
  const { serverPolicy } = input;
  return (
    evaluatePolicyKernel({
      facts,
      target: { kind: 'server' },
      operation: 'workspace.configure',
      mutating: true,
      serverPolicy,
    }).effect === 'allow' &&
    evaluatePolicyKernel({
      facts,
      target: { kind: 'server' },
      operation: 'turn.run',
      mutating: false,
      serverPolicy,
    }).effect === 'allow' &&
    evaluatePolicyKernel({
      facts,
      target: { kind: 'server' },
      operation: 'llm.gateway.use',
      mutating: false,
      serverPolicy,
    }).effect === 'allow' &&
    evaluatePolicyKernel({
      facts,
      target: personalWorkspace,
      operation: 'turn.run',
      mutating: true,
      serverPolicy,
    }).effect === 'allow' &&
    evaluatePolicyKernel({
      facts,
      target: personalWorkspace,
      operation: 'llm.gateway.use',
      mutating: true,
      serverPolicy,
    }).effect === 'allow' &&
    evaluatePolicyKernel({
      facts,
      target: personalWorkspace,
      operation: 'workspace.read',
      mutating: false,
      serverPolicy,
    }).effect === 'allow' &&
    evaluatePolicyKernel({
      facts,
      target: personalWorkspace,
      operation: 'thread.read',
      mutating: false,
      serverPolicy,
    }).effect === 'allow' &&
    evaluatePolicyKernel({
      facts,
      target: personalWorkspace,
      operation: 'artifact.read',
      mutating: false,
      serverPolicy,
    }).effect === 'allow'
  );
}
