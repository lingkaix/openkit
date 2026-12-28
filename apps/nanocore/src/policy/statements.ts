import { SHIPPED_CONTEXT_PRESETS } from '@openkit/app-api-schemas';
import {
  expandRestrictedOperations,
  PRODUCT_OPERATION_ACCESS_RIGHTS,
} from '@openkit/config-schema';
import {
  compareCodeUnits,
  type PolicyActionResourceV1,
  type PolicyAgentPrincipalV1,
  type PolicyBindingV1,
  type PolicyDocumentScopeV1,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  type PolicyExternalActionResourceV1,
  type PolicyGroupV1,
  type PolicyPermissionScopeSubjectV1,
  type PolicyPermissionV1Schema,
  type PolicyResourceV1Schema,
  type PolicyStageV1Schema,
  type PolicySubjectV1Schema,
  policySubjectMatchesPerson,
  policySubjectMatchesPrincipal,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import {
  NON_API_EXPOSURE_METADATA,
  OPERATION_METADATA,
  type OperationInsertionPoints,
  type OperationMetadata,
  type OperationPolicy,
} from '@openkit/protocol/operations';
import type { z } from 'zod';
import {
  compiledPolicyDocument,
  getValidatedPolicyDocument,
  RETIRED_SWITCH_ALIASES,
  registerValidatedPolicyDocument,
} from './compiled-policy.js';
import { statementAuthorApplies } from './default-policy.js';
import { evaluatePolicyKernel, policyScopeContains } from './workspace-access.js';

/** Release-authored bounds are part of the fixed reviewed template, never operator configuration. */
export const SECURITY_CONTAINMENT_LIMITS = Object.freeze({
  version: 'containment/v1',
  currentServer: 8,
  currentWorkspace: 2,
  cumulativeServer: 16,
  cumulativeWorkspace: 4,
  windowSeconds: 3_600,
  pendingServer: 16,
  pendingWorkspace: 4,
  actionSeconds: 60,
  reviewSeconds: 86_400,
});

/** Safe current references supplied by each native operation owner, never caller material. */
export interface PolicyProposal {
  readonly operation: string;
  readonly workspaceId: string | null;
  readonly resource: z.infer<typeof PolicyResourceV1Schema>;
  readonly inputReferences: Readonly<Record<string, string | null>>;
  readonly inputAttributes: Readonly<Record<string, string | number | boolean | null>>;
  readonly capabilityCallId: string | null;
  readonly subject: z.infer<typeof PolicySubjectV1Schema>;
  /** Verified current issuer selectors narrow gates and Tool conditions, never grants or observers. */
  readonly restrictingPrincipals?: readonly PolicyProposal['subject']['principal'][];
}

/** One active human restriction, as its author published it. */
export type HumanCondition = z.infer<typeof PolicyPermissionV1Schema>;

/** The Action rights that a human condition can restrict. Reads and writes can require approval. */
const ACTION_CONDITION_EFFECTS = {
  'action.discover': ['prohibit'],
  'action.read': ['prohibit', 'require_approval'],
  'action.execute': ['prohibit', 'require_approval'],
} satisfies Partial<Record<OperationPolicy, HumanCondition['effect'][]>>;
export type ActionConditionRight = keyof typeof ACTION_CONDITION_EFFECTS;

/** True for a right whose decision also reads the human Action conditions. */
export function isActionConditionRight(operation: string): operation is ActionConditionRight {
  return Object.hasOwn(ACTION_CONDITION_EFFECTS, operation);
}

/** Exact external Action target identifying one Workspace, origin, Connection, Action and version. */
export interface ExactExternalActionTarget {
  readonly workspaceId: string;
  readonly actionOrigin: PolicyExternalActionResourceV1['actionOrigin'];
  readonly connectionId: string;
  readonly actionId: string;
  readonly actionVersion: string;
}

function isExactExternalActionResource(
  resource: z.infer<typeof PolicyResourceV1Schema>,
  workspaceId: string
): resource is PolicyExternalActionResourceV1 {
  return resource.kind === 'external-action' && resource.workspaceId === workspaceId;
}

/**
 * Exact shape of the sole outside-write default-approval exception (ENG-SPC-RULES-1227):
 * individually named people, one Workspace, exact Action version and Connection, no wildcards or
 * groups, and no finite uses.
 */
export function isExactExternalWriteException(
  statement: PolicyDocumentV1['statements'][number],
  workspaceId: string
): statement is HumanCondition {
  if (
    statement.kind !== 'permission' ||
    statement.state !== 'active' ||
    statement.effect !== 'allow' ||
    statement.grant.kind !== 'ordinary' ||
    statement.authority.kind !== 'human' ||
    statement.author.kind !== 'human' ||
    statement.author.id !== statement.authority.userId
  )
    return false;
  const anchor = statement.lifetime.anchor;
  const [resource] = statement.scope.resources;
  return (
    anchor.kind === 'workspace' &&
    anchor.owner.kind === 'workspace' &&
    anchor.owner.workspaceId === workspaceId &&
    anchor.id === workspaceId &&
    statement.lifetime.uses === undefined &&
    statement.scope.actions.length === 1 &&
    statement.scope.actions[0] === 'action.execute' &&
    statement.scope.subjects.length > 0 &&
    statement.scope.subjects.every((subject) => subject.kind === 'human') &&
    statement.scope.resources.length === 1 &&
    resource !== undefined &&
    isExactExternalActionResource(resource, workspaceId)
  );
}

function isStableActionRestriction(statement: HumanCondition, workspaceId: string): boolean {
  const { actions, resources, subjects } = statement.scope;
  const { anchor, uses } = statement.lifetime;
  return (
    (statement.effect === 'prohibit' || statement.effect === 'require_approval') &&
    statement.grant.kind === 'ordinary' &&
    statement.author.kind === 'human' &&
    statement.authority.kind === 'human' &&
    statement.author.id === statement.authority.userId &&
    anchor.kind === 'workspace' &&
    anchor.id === workspaceId &&
    uses === undefined &&
    subjects.every(
      (subject) => subject.kind === 'human' || subject.kind === 'group' || subject.kind === 'agent'
    ) &&
    actions.length === 2 &&
    actions.includes('action.read') &&
    actions.includes('action.execute') &&
    resources.every(
      (resource) => resource.kind === 'action' && resource.workspaceId === workspaceId
    )
  );
}

function isWorkspaceContainer(
  resource: z.infer<typeof PolicyResourceV1Schema>,
  workspaceId: string
): boolean {
  return (
    resource.kind === 'container' &&
    resource.container.owner.kind === 'workspace' &&
    resource.container.owner.workspaceId === workspaceId &&
    resource.container.kind === 'workspace' &&
    resource.container.id === workspaceId
  );
}

/** A named feature can be absent from this release even in a well-formed document. */
export class UnavailablePolicyFeature extends Error {}

/** Derives supported points from the same operation definition, without another registry. */
export function policyOperationDefinition(operation: string): {
  readonly policyOperation: OperationPolicy;
  readonly points: Pick<
    OperationInsertionPoints,
    'stages' | 'modes' | 'participantKinds' | 'gateResults' | 'gateFailures'
  >;
} {
  const definition = checkPolicyOperation(operation);
  if (definition instanceof Error) throw definition;
  return definition;
}

function checkPolicyOperation(
  operation: string
): ReturnType<typeof policyOperationDefinition> | Error {
  if (operation === 'mcp.definition.approve')
    return {
      policyOperation: OPERATION_METADATA['approval.respond'].policyOperation,
      points: {
        ...policyOperationDefinition('mcp.call-tool').points,
        stages: ['decide'],
        modes: ['gate'],
        participantKinds: ['agent'],
        gateFailures: ['escalate-to-human'],
      },
    };
  if (!Object.hasOwn(OPERATION_METADATA, operation))
    return new UnavailablePolicyFeature('Policy operation is unavailable.');
  const definition = (OPERATION_METADATA as Readonly<Record<string, OperationMetadata>>)[
    operation
  ]!;
  const points = definition.insertionPoints;
  if (!points) return new UnavailablePolicyFeature('Policy insertion points are unavailable.');
  return { policyOperation: definition.policyOperation, points };
}

/** The currently supported exact selectors share one Workspace transaction owner. */
export function policyResourceWorkspace(
  resource: z.infer<typeof PolicyResourceV1Schema>
): string | null {
  if (resource.kind !== 'container') return resource.workspaceId;
  const container = resource.container;
  return container.kind === 'workspace' &&
    container.owner.kind === 'workspace' &&
    container.id === container.owner.workspaceId
    ? container.owner.workspaceId
    : null;
}

/** Exact User containers select the existing User home; other non-Workspace shapes do not. */
export function policyResourceUser(
  resource: z.infer<typeof PolicyResourceV1Schema>
): string | null {
  if (resource.kind !== 'container') return null;
  const container = resource.container;
  return container.kind === 'user' &&
    container.owner.kind === 'user' &&
    container.id === container.owner.userId
    ? container.owner.userId
    : null;
}

/**
 * Admission shape of the only human-authored ordinary allow: one Workspace and this one right.
 *
 * @param statement Authored Policy statement.
 * @param workspaceId Workspace that must anchor and scope the statement.
 * @returns True for an active, unlimited-use, human-only allowance of `vault.delegate-refresh`.
 */
function isExactDelegatedRefreshAllowance(
  statement: PolicyDocumentV1['statements'][number],
  workspaceId: string
): statement is z.infer<typeof PolicyPermissionV1Schema> {
  if (
    statement.kind !== 'permission' ||
    statement.state !== 'active' ||
    statement.effect !== 'allow' ||
    statement.grant.kind !== 'ordinary' ||
    statement.authority.kind !== 'human' ||
    statement.author.kind !== 'human' ||
    statement.author.id !== statement.authority.userId
  )
    return false;
  const anchor = statement.lifetime.anchor;
  const [resource] = statement.scope.resources;
  return (
    anchor.kind === 'workspace' &&
    anchor.owner.kind === 'workspace' &&
    anchor.owner.workspaceId === workspaceId &&
    anchor.id === workspaceId &&
    statement.lifetime.uses === undefined &&
    statement.scope.actions.length === 1 &&
    statement.scope.actions[0] === 'vault.delegate-refresh' &&
    statement.scope.subjects.length > 0 &&
    statement.scope.subjects.every((subject) => subject.kind === 'human') &&
    statement.scope.resources.length === 1 &&
    resource?.kind === 'container' &&
    resource.container.kind === 'workspace' &&
    resource.container.owner.kind === 'workspace' &&
    resource.container.owner.workspaceId === workspaceId &&
    resource.container.id === workspaceId
  );
}

/** Logical approval identity excludes the execution attempt's existing call identifier. */
export function policyProposalDigest(proposal: PolicyProposal): string {
  const { capabilityCallId: _attempt, ...logical } = proposal;
  return policyDigest(logical);
}

/** Empty Policy still has an exact revision and cannot supply a participant grant. */
export const EMPTY_POLICY_DOCUMENT: PolicyDocumentV1 = registerValidatedPolicyDocument({
  schemaVersion: 1,
  statements: [],
});

/**
 * Entries that had a switch which never turned anything off. A stored Policy may still hold such a
 * control: it stays readable and without effect, and a change of the Policy cannot add one.
 */
const GROUPS_WITHOUT_SWITCH: ReadonlySet<string> = new Set(['worker-control', 'nanohost']);

/** The group that a control names although it has no switch, or null. */
export function groupWithoutSwitch(
  statement: PolicyDocumentV1['statements'][number]
): string | null {
  const control = serverControl(statement);
  if (control instanceof Error) throw control;
  return control?.kind === 'route-group-switch' && GROUPS_WITHOUT_SWITCH.has(control.id)
    ? control.id
    : null;
}

/** The retired switch group that a statement names and the successor group it still closes, or null. */
export function retiredSwitchGroup(
  statement: PolicyDocumentV1['statements'][number]
): { readonly group: string; readonly closes: string } | null {
  const control = serverControl(statement);
  if (control instanceof Error) throw control;
  if (control?.kind !== 'route-group-switch') return null;
  const closes = RETIRED_SWITCH_ALIASES[control.id];
  return closes ? { group: control.id, closes } : null;
}

/** Reserved Server controls activate fixed narrowing templates, never a requesting Agent grant. */
function serverControl(statement: PolicyDocumentV1['statements'][number]):
  | {
      kind: 'route-group-switch' | 'context-preset';
      id: string;
    }
  | null
  | Error {
  const resources = [...statement.scope.resources];
  if (statement.kind === 'binding') resources.push(...statement.inputDisclosure.resources);
  const kinds = new Set(
    [
      statement.lifetime.anchor,
      ...resources.flatMap((r) => (r.kind === 'container' ? [r.container] : [])),
    ]
      .map((container) => container.kind)
      .filter((kind) => kind === 'route-group-switch' || kind === 'context-preset')
  );
  if (!kinds.size) return null;
  const kind = kinds.has('context-preset') ? 'context-preset' : 'route-group-switch';
  const label = kind === 'context-preset' ? 'Context presets' : 'Route-group switches';
  if (statement.kind !== 'permission')
    return new Error(`${label} require an ordinary human permission.`);
  const subject = statement.scope.subjects[0];
  const resource = statement.scope.resources[0];
  const anchor = statement.lifetime.anchor;
  if (
    kinds.size !== 1 ||
    !['active', 'inactive'].includes(statement.state) ||
    statement.effect !== (kind === 'context-preset' ? 'allow' : 'prohibit') ||
    statement.grant.kind !== 'ordinary' ||
    statement.author.kind !== 'human' ||
    statement.authority.kind !== 'human' ||
    statement.author.id !== statement.authority.userId ||
    statement.scope.subjects.length !== 1 ||
    subject?.kind !== 'human' ||
    subject.id !== statement.author.id ||
    statement.scope.actions.length !== 1 ||
    statement.scope.actions[0] !== 'workspace.configure' ||
    statement.scope.resources.length !== 1 ||
    resource?.kind !== 'container' ||
    resource.container.owner.kind !== 'server' ||
    resource.container.kind !== kind ||
    anchor.owner.kind !== 'server' ||
    anchor.kind !== 'server' ||
    anchor.id !== 'server' ||
    (kind === 'route-group-switch' && statement.lifetime.notAfter !== undefined) ||
    statement.lifetime.uses !== undefined
  )
    return new Error(`${label} require exact human Server control scope and lifetime.`);
  const id = resource.container.id;
  if (kind === 'context-preset') {
    if (!SHIPPED_CONTEXT_PRESETS.some((preset) => preset === id))
      return new UnavailablePolicyFeature('Context preset is unavailable.');
  } else if (
    !GROUPS_WITHOUT_SWITCH.has(id) &&
    !Object.hasOwn(RETIRED_SWITCH_ALIASES, id) &&
    ![...Object.values(OPERATION_METADATA), ...Object.values(NON_API_EXPOSURE_METADATA)].some(
      (descriptor) =>
        descriptor.exposure.kind === 'switchable' &&
        descriptor.exposure.owner.length > 0 &&
        descriptor.exposure.group === id
    )
  )
    return new UnavailablePolicyFeature('Route-group switch group is unavailable.');
  return { kind, id };
}

/** The restrict-only Server reviewer has no Turn lifetime or ordinary agent approval authority. */
function isServerSecurityReviewBinding(binding: PolicyBindingV1): boolean {
  const anchor = binding.lifetime.anchor;
  return (
    binding.participant.kind === 'agent' &&
    binding.participant.id === 'security-review' &&
    binding.mode === 'gate' &&
    binding.stage === 'decide' &&
    binding.failure === 'escalate-to-human' &&
    anchor.owner.kind === 'server' &&
    anchor.kind === 'server' &&
    anchor.id === 'server'
  );
}

/**
 * Checks the native subset before an authored Policy collection can be admitted.
 *
 * Returns a deep-frozen PolicyDocumentV1 registered in the validated-revision cache so unchanged
 * frozen revisions hit in O(1), while any mutable caller-owned input always validates fresh.
 */
export function validatePolicyDocument(input: unknown): PolicyDocumentV1 {
  const document = checkPolicyDocument(input);
  if (document instanceof Error) throw document;
  return document;
}

/** Returns only schema or semantic rejections. An exception is a failure to check the document. */
export function checkPolicyDocument(input: unknown): PolicyDocumentV1 | Error {
  const cached = getValidatedPolicyDocument(input);
  if (cached) return cached.document;
  const parsed = PolicyDocumentV1Schema.safeParse(input);
  if (!parsed.success) return parsed.error;
  const document = parsed.data;
  const positions = new Set<string>();
  const exposureGroups = new Set<string>();
  const contextPresets = new Set<string>();
  let activeRepairAllocation = false;
  for (const statement of document.statements) {
    const scopes =
      statement.kind === 'binding'
        ? [statement.scope, statement.inputDisclosure]
        : [statement.scope];
    if (
      scopes.some((scope) => scope.subjects.some((subject) => subject.kind === 'process')) &&
      (statement.kind !== 'permission' || statement.effect !== 'prohibit')
    )
      return new Error('Process selectors are only available for prohibitions.');
    if (
      statement.kind === 'permission' &&
      statement.grant.kind === 'worker-environment-maintenance'
    ) {
      // PolicyDocumentV1Schema already checked agentOperations. The same narrow scope applies with or without it.
      const subject = statement.scope.subjects[0];
      const resource = statement.scope.resources[0];
      const anchor = statement.lifetime.anchor;
      if (
        statement.effect !== 'allow' ||
        statement.author.kind !== 'human' ||
        statement.authority.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        statement.scope.subjects.length !== 1 ||
        subject?.kind !== 'human' ||
        subject.id !== statement.author.id ||
        statement.scope.actions.length !== 1 ||
        statement.scope.actions[0] !== 'worker-environment.maintenance-apply' ||
        statement.scope.resources.length !== 1 ||
        resource?.kind !== 'container' ||
        resource.container.owner.kind !== 'server' ||
        resource.container.kind !== 'agent' ||
        /[*?]/.test(resource.container.id) ||
        anchor.owner.kind !== 'server' ||
        anchor.kind !== 'agent' ||
        anchor.id !== resource.container.id ||
        statement.lifetime.uses !== undefined
      )
        return new Error(
          'Worker maintenance requires the human author and one exact Server Agent.'
        );
      continue;
    }
    if (statement.kind === 'permission' && statement.grant.kind === 'repair.model-call') {
      const anchor = statement.lifetime.anchor;
      const resource = statement.scope.resources[0];
      if (
        statement.effect !== 'allow' ||
        statement.author.kind !== 'human' ||
        statement.authority.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        statement.scope.subjects.some((subject) => subject.kind !== 'human') ||
        statement.scope.actions.length !== 1 ||
        statement.scope.actions[0] !== 'repair.model-call' ||
        statement.scope.resources.length !== 1 ||
        resource?.kind !== 'container' ||
        resource.container.owner.kind !== 'server' ||
        resource.container.kind !== 'server' ||
        resource.container.id !== 'server' ||
        anchor.owner.kind !== 'server' ||
        anchor.kind !== 'server' ||
        anchor.id !== 'server' ||
        statement.lifetime.uses !== undefined
      )
        return new Error(
          'Repair allocation requires its exact human-authored Server Policy scope.'
        );
      if (statement.state === 'active') {
        if (activeRepairAllocation)
          return new Error('Only one Server repair allocation can be active.');
        activeRepairAllocation = true;
      }
      continue;
    }
    if (
      statement.state === 'active' &&
      statement.scope.resources.some(
        (resource) => resource.kind === 'action' || resource.kind === 'external-action'
      )
    ) {
      const anchor = statement.lifetime.anchor;
      if (
        statement.kind !== 'permission' ||
        anchor.owner.kind !== 'workspace' ||
        (!isExactExternalWriteException(statement, anchor.owner.workspaceId) &&
          !isStableActionRestriction(statement, anchor.owner.workspaceId))
      ) {
        return new Error(
          'An Action selector requires a Workspace use restriction or an exact outside-write exception.'
        );
      }
      continue;
    }
    const quarantine = statement.lifetime.anchor.kind === 'quarantine';
    if (
      quarantine &&
      (statement.kind !== 'permission' ||
        statement.effect !== 'prohibit' ||
        statement.grant.kind !== 'ordinary' ||
        statement.lifetime.notAfter !== undefined ||
        statement.lifetime.uses !== undefined)
    )
      return new Error('Quarantine requires an ordinary prohibition without expiry or uses.');
    if (
      statement.scope.resources.some(
        (resource) =>
          resource.kind === 'container' && resource.container.kind === 'containment-template'
      )
    ) {
      const subject = statement.scope.subjects[0];
      const resource = statement.scope.resources[0];
      const anchor = statement.lifetime.anchor;
      const reason = 'Containment requires its exact reviewed human Server permission template.';
      if (
        statement.kind !== 'permission' ||
        statement.effect !== 'allow' ||
        statement.grant.kind !== 'ordinary' ||
        statement.author.kind !== 'human' ||
        statement.authority.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        statement.scope.subjects.length !== 1 ||
        subject?.kind !== 'human' ||
        subject.id !== statement.author.id ||
        statement.scope.actions.length !== 1 ||
        statement.scope.actions[0] !== 'security.containment' ||
        statement.scope.resources.length !== 1 ||
        resource?.kind !== 'container' ||
        resource.container.owner.kind !== 'server' ||
        anchor.owner.kind !== 'server' ||
        anchor.kind !== 'server' ||
        anchor.id !== 'server' ||
        statement.lifetime.uses !== undefined
      )
        return new Error(reason);
      if (resource.container.id !== policyDigest(SECURITY_CONTAINMENT_LIMITS))
        return new UnavailablePolicyFeature(reason);
      continue;
    }
    const control = serverControl(statement);
    if (control instanceof Error) return control;
    if (control) {
      if (control.kind === 'route-group-switch') {
        if (exposureGroups.has(control.id))
          return new Error('Duplicate route-group switch control.');
        exposureGroups.add(control.id);
      } else if (statement.state === 'active') {
        if (contextPresets.has(control.id)) return new Error('Duplicate active context preset.');
        contextPresets.add(control.id);
      }
      continue;
    }
    // The native containment producer validates activation authority. Reading its committed
    // restriction must not depend on a delegation or author that can later be withdrawn.
    if (quarantine || statement.state === 'inactive') continue;
    if (statement.kind === 'agent-principal') {
      if (
        statement.author.kind !== 'human' ||
        statement.authority.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        statement.lifetime.uses !== undefined ||
        statement.scope.subjects.length !== 1 ||
        statement.scope.subjects[0]?.kind !== 'agent' ||
        statement.scope.subjects[0].id !== statement.agentId
      )
        return new Error(
          'Agent identity requires an explicit human root and its own finite native domain.'
        );
      const anchor = statement.lifetime.anchor;
      const workspaceId = anchor.owner.kind === 'workspace' ? anchor.owner.workspaceId : null;
      const server =
        anchor.owner.kind === 'server' && anchor.kind === 'server' && anchor.id === 'server';
      const workspace =
        anchor.owner.kind === 'workspace' &&
        ['workspace', 'turn'].includes(anchor.kind) &&
        (anchor.kind !== 'workspace' || anchor.id === workspaceId) &&
        statement.scope.actions.every((action) => action === 'tool.use') &&
        statement.scope.resources.every(
          (resource) => resource.kind === 'mcp-tool' && resource.workspaceId === workspaceId
        );
      if (
        !workspace &&
        !(
          server &&
          statement.scope.resources.every(
            (resource) =>
              resource.kind === 'container' &&
              ((resource.container.owner.kind === 'server' &&
                resource.container.kind === 'server' &&
                resource.container.id === 'server') ||
                (statement.agentId === 'security-review' &&
                  (policyResourceWorkspace(resource) !== null ||
                    policyResourceUser(resource) !== null)))
          )
        )
      )
        return new Error('Agent domain requires one exact native scope.');
      continue;
    }
    // Goal activation is admitted separately against its jointly approved request.
    // Structural admission alone supplies no Goal authority to a consumer.
    if (statement.kind === 'delegation' && statement.purpose === 'goal-domain') {
      const source = statement.source!;
      const anchor = statement.lifetime.anchor;
      if (
        statement.author.kind !== 'human' ||
        statement.authority.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        statement.delegate.kind !== 'agent' ||
        anchor.owner.kind !== 'workspace' ||
        anchor.owner.workspaceId !== source.workspaceId ||
        anchor.kind !== 'goal' ||
        anchor.id !== source.goalId
      )
        return new Error('Active Goal domain requires its human author and exact Goal anchor.');
      continue;
    }
    if (statement.kind === 'permission' && statement.grant.kind === 'worker-git-read-maintenance') {
      const subject = statement.scope.subjects[0];
      const resource = statement.scope.resources[0];
      const anchor = statement.lifetime.anchor;
      if (
        statement.effect !== 'allow' ||
        statement.author.kind !== 'human' ||
        statement.authority.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        statement.scope.subjects.length !== 1 ||
        subject?.kind !== 'human' ||
        statement.scope.actions.length !== 1 ||
        statement.scope.actions[0] !== 'administration.configuration.apply' ||
        statement.scope.resources.length !== 1 ||
        resource?.kind !== 'container' ||
        resource.container.owner.kind !== 'server' ||
        resource.container.kind !== 'agent' ||
        anchor.owner.kind !== 'server' ||
        anchor.kind !== 'agent' ||
        anchor.id !== resource.container.id ||
        statement.lifetime.uses !== undefined
      )
        return new Error(
          'Finite maintenance requires its human root and exact Server Agent scope.'
        );
      continue;
    }
    if (
      statement.kind === 'permission' &&
      statement.authority.kind === 'delegation' &&
      statement.grant.kind === 'ordinary'
    ) {
      const anchor = statement.lifetime.anchor;
      const subject = statement.scope.subjects[0];
      const workspaceId = anchor.owner.kind === 'workspace' ? anchor.owner.workspaceId : null;
      const reason =
        'Delegated Goal permission requires its native Coordinator and Workspace scope.';
      if (
        statement.scope.actions.some(
          (action) => !Object.hasOwn(PRODUCT_OPERATION_ACCESS_RIGHTS, action)
        )
      )
        return new UnavailablePolicyFeature(reason);
      if (
        (statement.effect !== 'allow' && statement.effect !== 'prohibit') ||
        statement.author.kind !== 'agent' ||
        statement.author.id !== 'goal-coordinator' ||
        statement.scope.subjects.length !== 1 ||
        subject?.kind !== 'agent' ||
        subject.id === statement.author.id ||
        anchor.owner.kind !== 'workspace' ||
        !['goal', 'thread', 'turn'].includes(anchor.kind) ||
        statement.scope.resources.some((resource) =>
          resource.kind !== 'container'
            ? resource.workspaceId !== workspaceId
            : resource.container.owner.kind !== 'workspace' ||
              resource.container.owner.workspaceId !== workspaceId
        )
      )
        return new Error(reason);
      // The native reader checks the exact current root. A withdrawn or replaced
      // root suspends this permission; it must not prevent that root's withdrawal.
      continue;
    }
    if (
      statement.kind === 'permission' &&
      statement.grant.kind === 'ordinary' &&
      statement.effect === 'prohibit' &&
      statement.scope.subjects.some((subject) => subject.kind === 'process')
    ) {
      const anchor = statement.lifetime.anchor;
      const workspaceId = anchor.owner.kind === 'workspace' ? anchor.owner.workspaceId : null;
      if (
        statement.author.kind !== 'human' ||
        statement.authority.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        anchor.owner.kind !== 'workspace' ||
        anchor.kind !== 'workspace' ||
        anchor.id !== anchor.owner.workspaceId ||
        statement.lifetime.uses !== undefined ||
        statement.scope.subjects.some(
          (subject) => subject.kind === 'process' && subject.workspaceId !== workspaceId
        ) ||
        statement.scope.resources.some(
          (resource) => policyResourceWorkspace(resource) !== workspaceId
        )
      )
        return new Error(
          'Process prohibitions require their exact human-authored Workspace scope.'
        );
      continue;
    }
    if (
      statement.kind === 'permission' &&
      statement.grant.kind === 'ordinary' &&
      statement.authority.kind === 'human' &&
      statement.effect === 'allow' &&
      statement.scope.actions.includes('vault.delegate-refresh')
    ) {
      // The only human-authored allow extends Gateway refresh delegation inside one Workspace.
      // Other human allows keep the Tool-condition refusal below.
      const anchor = statement.lifetime.anchor;
      if (
        anchor.owner.kind !== 'workspace' ||
        !isExactDelegatedRefreshAllowance(
          { ...statement, state: 'active' },
          anchor.owner.workspaceId
        )
      )
        return new Error('Human delegated-refresh allowance requires one exact Workspace scope.');
      continue;
    }
    if (
      statement.kind === 'permission' &&
      statement.grant.kind === 'ordinary' &&
      statement.authority.kind === 'human' &&
      statement.effect === 'prohibit' &&
      statement.lifetime.anchor.owner.kind === 'server'
    ) {
      const anchor = statement.lifetime.anchor;
      const hasGroupSubject = statement.scope.subjects.some((subject) => subject.kind === 'group');
      if (
        hasGroupSubject &&
        statement.scope.resources.some(
          (resource) => resource.kind === 'container' && resource.container.owner.kind === 'user'
        )
      )
        return new Error(
          'Group subjects are not supported on user-container restrictions. Use named human subjects on user containers; groups are accepted in Server and Workspace container prohibitions, Workspace Tool restrictions, Workspace Action restrictions, and Workspace resource prohibitions.'
        );
      const subjectIds = new Set(
        statement.scope.subjects.flatMap((subject) =>
          subject.kind === 'human' ? [subject.id] : []
        )
      );
      const validResource = (
        resource: PolicyDocumentV1['statements'][number]['scope']['resources'][number]
      ) => {
        if (resource.kind !== 'container') return false;
        const { owner, kind, id } = resource.container;
        if (owner.kind === 'server') return kind === 'server' && id === 'server';
        if (owner.kind === 'user')
          return kind === 'user' && id === owner.userId && subjectIds.has(owner.userId);
        return owner.kind === 'workspace' && kind === 'workspace' && id === owner.workspaceId;
      };
      const reason =
        'Human Server prohibitions require named human or group subjects, closed product operations, canonical container resources, and no finite uses.';
      if (
        statement.scope.actions.some(
          (action) => !Object.hasOwn(PRODUCT_OPERATION_ACCESS_RIGHTS, action)
        )
      )
        return new UnavailablePolicyFeature(reason);
      if (
        statement.author.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        anchor.kind !== 'server' ||
        anchor.id !== 'server' ||
        statement.lifetime.uses !== undefined ||
        statement.scope.subjects.some(
          (subject) => subject.kind !== 'human' && subject.kind !== 'group'
        ) ||
        statement.scope.resources.some((resource) => !validResource(resource))
      )
        return new Error(reason);
      continue;
    }
    if (
      statement.kind === 'permission' &&
      statement.grant.kind === 'ordinary' &&
      statement.authority.kind === 'human' &&
      statement.scope.actions.some((action) => isActionConditionRight(action))
    ) {
      const anchor = statement.lifetime.anchor;
      const workspaceId = anchor.owner.kind === 'workspace' ? anchor.owner.workspaceId : null;
      if (statement.effect === 'allow')
        return new Error('An outside-write approval exception requires one exact external Action.');
      const reason =
        'Human Action conditions require human or group subjects and the exact Workspace, without finite uses. Only action.read and action.execute can require approval.';
      if (
        statement.scope.actions.some(
          (action) =>
            !isActionConditionRight(action) ||
            !ACTION_CONDITION_EFFECTS[action].some((effect) => effect === statement.effect)
        )
      )
        return new UnavailablePolicyFeature(reason);
      if (
        statement.author.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        anchor.owner.kind !== 'workspace' ||
        anchor.kind !== 'workspace' ||
        anchor.id !== anchor.owner.workspaceId ||
        statement.lifetime.uses !== undefined ||
        statement.scope.subjects.some(
          (subject) => subject.kind !== 'human' && subject.kind !== 'group'
        ) ||
        statement.scope.resources.some(
          (resource) => !isWorkspaceContainer(resource, workspaceId ?? '')
        )
      )
        return new Error(reason);
      continue;
    }
    if (
      statement.kind === 'permission' &&
      statement.grant.kind === 'ordinary' &&
      statement.authority.kind === 'human'
    ) {
      const anchor = statement.lifetime.anchor;
      const workspaceId = anchor.owner.kind === 'workspace' ? anchor.owner.workspaceId : null;
      if (
        !['prohibit', 'require_approval'].includes(statement.effect) ||
        statement.author.kind !== 'human' ||
        statement.author.id !== statement.authority.userId ||
        anchor.owner.kind !== 'workspace' ||
        anchor.kind !== 'workspace' ||
        anchor.id !== anchor.owner.workspaceId ||
        statement.lifetime.uses !== undefined ||
        statement.scope.actions.some((action) => action !== 'tool.use') ||
        statement.scope.resources.some(
          (resource) => resource.kind !== 'mcp-tool' || resource.workspaceId !== workspaceId
        )
      )
        return new Error(
          'Human Tool conditions require exact Workspace Tool scope without finite uses.'
        );
      continue;
    }
    // Other forms stay declarations until their native authority consumer exists.
    if (statement.kind !== 'binding')
      return new UnavailablePolicyFeature('This Policy form must remain inactive.');
    const definition = checkPolicyOperation(statement.operation);
    if (definition instanceof Error) return definition;
    const { points: native, policyOperation } = definition;
    if (native.modes.length === 0)
      return new UnavailablePolicyFeature('Policy binding operation is unavailable.');
    if (!native.stages.includes(statement.stage) || !native.modes.includes(statement.mode))
      return new UnavailablePolicyFeature('Policy binding stage or mode is unavailable.');
    const stage = { observe: 'completed', advise: 'propose', transform: 'propose', gate: 'decide' };
    if (
      !native.participantKinds.includes(statement.participant.kind) ||
      (statement.participant.kind === 'agent' &&
        (statement.mode !== 'gate' || statement.stage !== 'decide'))
    )
      return new UnavailablePolicyFeature(
        'Agent participation is only available for the I16 deciding gate.'
      );
    if (statement.stage !== stage[statement.mode])
      return new Error('Policy mode is at the wrong stage.');
    // I16 has no resolvable safe output owner for advice or replacement bodies.
    // Refuse both active and shadow admission before any proposal can be disclosed.
    if (statement.mode === 'transform' || statement.mode === 'advise')
      return new UnavailablePolicyFeature('I16 safe participant output reference is unavailable.');
    if (statement.mode === 'observe' && statement.lifetime.uses !== undefined)
      return new UnavailablePolicyFeature('Finite-use completed observation is unavailable.');
    if (
      statement.author.kind !== 'human' ||
      statement.authority.kind !== 'human' ||
      statement.author.id !== statement.authority.userId
    )
      return new Error('Active participant authority requires its admitted human author.');
    if (
      native.participantKinds.includes('agent') &&
      statement.scope.subjects.some((subject) => subject.kind !== 'human')
    )
      return new UnavailablePolicyFeature('Agent principal authority is not active.');
    if (
      statement.mode === 'gate' &&
      !native.gateFailures.includes(statement.failure as 'error' | 'escalate-to-human')
    )
      return new UnavailablePolicyFeature('Policy gate failure disposition is unavailable.');
    const resources = statement.scope.resources;
    const workspaceIds = new Set(resources.map(policyResourceWorkspace));
    const anchor = statement.lifetime.anchor;
    const userIds = new Set(resources.map(policyResourceUser));
    const serverReview = isServerSecurityReviewBinding(statement);
    const userOwner =
      userIds.size === 1 &&
      !userIds.has(null) &&
      (serverReview ||
        (anchor.owner.kind === 'user' &&
          userIds.has(anchor.owner.userId) &&
          anchor.kind === 'user' &&
          anchor.id === anchor.owner.userId &&
          statement.participant.kind !== 'agent'));
    const workspaceOwner =
      workspaceIds.size === 1 &&
      !workspaceIds.has(null) &&
      (serverReview ||
        (anchor.owner.kind === 'workspace' &&
          workspaceIds.has(anchor.owner.workspaceId) &&
          ['workspace', 'turn'].includes(anchor.kind) &&
          (anchor.kind !== 'workspace' || anchor.id === anchor.owner.workspaceId)));
    if (!userOwner && !workspaceOwner)
      return new Error(
        'Active binding requires one Workspace transaction owner and a current Workspace or Turn anchor.'
      );
    if (
      statement.scope.actions.some(
        (action) => !expandRestrictedOperations([action]).includes(policyOperation)
      )
    )
      return new UnavailablePolicyFeature('Policy binding requires its registered action.');
    if (!policyScopeContains(statement.scope, statement.inputDisclosure))
      return new Error('Participant input disclosure exceeds its admitted binding scope.');
    const position = JSON.stringify([
      statement.operation,
      statement.stage,
      statement.mode,
      statement.order,
    ]);
    if (positions.has(position))
      return new Error('Active binding order must be explicit and unique.');
    positions.add(position);
  }
  if (
    document.statements.some(
      (statement) =>
        statement.authority.kind === 'delegation' &&
        statement.lifetime.anchor.kind !== 'quarantine' &&
        (statement.kind !== 'permission' ||
          statement.grant.kind !== 'ordinary' ||
          statement.author.kind !== 'agent' ||
          statement.author.id !== 'goal-coordinator')
    )
  )
    return new UnavailablePolicyFeature('This delegated Policy form is unavailable.');
  const agents = document.statements.filter(
    (s): s is PolicyAgentPrincipalV1 => s.kind === 'agent-principal' && s.state === 'active'
  );
  if (new Set(agents.map((s) => s.agentId)).size !== agents.length)
    return new Error('Active agent identities must be unique.');
  for (const agent of agents) {
    const seen = new Set<string>();
    let current: PolicyAgentPrincipalV1 | undefined = agent;
    while (current) {
      if (seen.has(current.agentId)) return new Error('Agent responsibility chain is cyclic.');
      seen.add(current.agentId);
      if (current.responsibleHumanId !== agent.responsibleHumanId)
        return new Error('Agent responsibility chain changes its terminal human.');
      if (current.responsibility.kind === 'human') {
        if (current.responsibility.id !== agent.responsibleHumanId)
          return new Error('Agent responsibility must end at its declared human.');
        break;
      }
      current = agents.find((s) => s.agentId === current!.responsibility.id);
      if (!current) return new Error('Agent responsibility chain is unavailable.');
    }
  }
  for (const binding of document.statements) {
    if (
      binding.kind !== 'binding' ||
      binding.state === 'inactive' ||
      binding.participant.kind !== 'agent'
    )
      continue;
    let agent = agents.find((value) => value.agentId === binding.participant.id);
    if (!agent || policyDigest(agent) !== binding.participant.version)
      return new Error('Agent binding must pin its active declaration.');
    // The chain was checked above; every edge also limits the declared disclosure domain.
    for (;;) {
      if (
        !policyScopeContains(
          { ...agent.scope, subjects: binding.inputDisclosure.subjects },
          binding.inputDisclosure
        )
      )
        return new Error('Agent input disclosure exceeds its current declared domain.');
      if (agent.responsibility.kind === 'human') break;
      const next = agents.find((value) => value.agentId === agent!.responsibility.id);
      if (!next) return new Error('Agent responsibility chain is unavailable.');
      agent = next;
    }
  }
  return registerValidatedPolicyDocument(document);
}

/** Candidate preparation stamps actual native authorship and preserves unchanged versions. */
export function preparePolicyDocument(input: {
  readonly current: PolicyDocumentV1;
  readonly proposed: unknown;
  readonly userId: string;
  readonly now: string;
}): {
  document: PolicyDocumentV1;
  diff: { added: string[]; changed: string[]; removed: string[] };
  classification: 'unchanged' | 'narrowing' | 'widening';
} {
  const proposed = PolicyDocumentV1Schema.parse(input.proposed);
  const current = new Map(input.current.statements.map((statement) => [statement.id, statement]));
  const diff = { added: [] as string[], changed: [] as string[], removed: [] as string[] };
  const statements = proposed.statements.map((statement) => {
    const previous = current.get(statement.id);
    const { author: _author, authoredAt: _authoredAt, ...content } = statement;
    const oldContent = previous
      ? (({ author: _a, authoredAt: _t, ...rest }) => rest)(previous)
      : null;
    if (
      previous &&
      effectivePolicyStatementDigest(content, proposed) ===
        effectivePolicyStatementDigest(oldContent, input.current)
    )
      return previous;
    (previous ? diff.changed : diff.added).push(statement.id);
    return {
      ...statement,
      author: { kind: 'human' as const, id: input.userId },
      authority: { kind: 'human' as const, userId: input.userId },
      authoredAt: input.now,
      ...(statement.kind === 'agent-principal'
        ? {
            creator:
              previous?.kind === 'agent-principal'
                ? previous.creator
                : { kind: 'human' as const, id: input.userId },
          }
        : {}),
    };
  });
  // Only references to the same submitted declaration follow native authorship stamping.
  for (const statement of statements) {
    if (
      statement.kind !== 'binding' ||
      statement.participant.kind !== 'agent' ||
      ![...diff.added, ...diff.changed].includes(statement.id)
    )
      continue;
    const source = proposed.statements.find(
      (s) => s.kind === 'agent-principal' && s.agentId === statement.participant.id
    );
    const prepared = statements.find(
      (s) => s.kind === 'agent-principal' && s.agentId === statement.participant.id
    );
    if (source && prepared && statement.participant.version === policyDigest(source))
      statement.participant = { ...statement.participant, version: policyDigest(prepared) };
  }
  const retained = new Set(statements.map(({ id }) => id));
  diff.removed = input.current.statements.filter(({ id }) => !retained.has(id)).map(({ id }) => id);
  const document = validatePolicyDocument({
    schemaVersion: 1,
    ...(proposed.groups !== undefined ? { groups: proposed.groups } : {}),
    statements,
  });
  // Only the author's passive observer reductions prove narrower disclosure.
  const groupsChanged =
    policyDigest(document.groups ?? []) !== policyDigest(input.current.groups ?? []);
  const changed = diff.added.length || diff.changed.length || diff.removed.length || groupsChanged;
  const narrowing =
    !groupsChanged &&
    diff.added.length === 0 &&
    diff.removed.every((id) => isNarrowedObservation(current.get(id), undefined, input.userId)) &&
    diff.changed.every((id) =>
      isNarrowedObservation(
        current.get(id),
        document.statements.find((statement) => statement.id === id),
        input.userId
      )
    );
  const classification = !changed ? 'unchanged' : narrowing ? 'narrowing' : 'widening';
  return { document, diff, classification };
}

/** Proves less observation disclosure while keeping participant, author and lifetime authority bounded. */
function isNarrowedObservation(
  before: PolicyDocumentV1['statements'][number] | undefined,
  after: PolicyDocumentV1['statements'][number] | undefined,
  userId: string
): boolean {
  if (
    before?.kind !== 'binding' ||
    before.mode !== 'observe' ||
    before.author.kind !== 'human' ||
    before.author.id !== userId ||
    before.authority.kind !== 'human' ||
    before.authority.userId !== userId
  )
    return false;
  if (!after) return true;
  if (
    after.kind !== 'binding' ||
    after.mode !== 'observe' ||
    after.author.kind !== 'human' ||
    after.author.id !== userId ||
    (after.state !== before.state && after.state !== 'inactive') ||
    before.lifetime.uses !== undefined ||
    after.lifetime.uses !== undefined
  )
    return false;
  const fixedContent = (statement: PolicyBindingV1) => {
    const {
      author: _author,
      authoredAt: _at,
      scope: _scope,
      inputDisclosure: _input,
      lifetime: _lifetime,
      state: _state,
      ...fixed
    } = statement;
    return fixed;
  };
  const expiry = (value: string | undefined) =>
    value ? Date.parse(value) : Number.POSITIVE_INFINITY;
  return (
    policyDigest(fixedContent(before)) === policyDigest(fixedContent(after)) &&
    policyDigest(before.lifetime.anchor) === policyDigest(after.lifetime.anchor) &&
    expiry(after.lifetime.notAfter) <= expiry(before.lifetime.notAfter) &&
    policyScopeContains(before.scope, after.scope) &&
    policyScopeContains(before.inputDisclosure, after.inputDisclosure)
  );
}

/** Matches the exact subject and Tool target of the closed schema-independent pilot input. */
export function policyScopeIncludesProposal(
  scope: {
    readonly subjects: readonly PolicyPermissionScopeSubjectV1[];
    readonly actions: readonly string[];
    readonly resources: readonly z.infer<typeof PolicyResourceV1Schema>[];
  },
  proposal: PolicyProposal,
  modeOrRestrictOnly: PolicyBindingV1['mode'] | boolean = false,
  groups?: readonly PolicyGroupV1[]
): boolean {
  const restrictOnly = modeOrRestrictOnly === true || modeOrRestrictOnly === 'gate';
  const observeResponsibleHuman =
    modeOrRestrictOnly === 'observe' && proposal.subject.principal.kind === 'agent';
  return (
    scope.subjects.some(
      (selector) =>
        policySubjectMatchesPrincipal(selector, proposal.subject.principal, groups) ||
        (restrictOnly &&
          (proposal.restrictingPrincipals ?? []).some((issuer) =>
            policySubjectMatchesPrincipal(selector, issuer, groups)
          )) ||
        (observeResponsibleHuman &&
          policySubjectMatchesPerson(selector, proposal.subject.responsibleHumanId, groups))
    ) &&
    expandRestrictedOperations(scope.actions).includes(
      policyOperationDefinition(proposal.operation).policyOperation
    ) &&
    (proposal.workspaceId === null
      ? policyResourceUser(proposal.resource) !== null
      : policyResourceWorkspace(proposal.resource) === proposal.workspaceId) &&
    scope.resources.some((resource) => policyDigest(resource) === policyDigest(proposal.resource))
  );
}

/** Selects only exact-scope bindings; history or a responsible human supplies no grant. */
export function selectPolicyBindings(input: {
  readonly document: PolicyDocumentV1;
  readonly proposal: PolicyProposal;
  readonly stage?: z.infer<typeof PolicyStageV1Schema>;
  readonly now: number;
  readonly authorCurrent: (authorId: string) => boolean;
  readonly anchorCurrent: (anchor: PolicyBindingV1['lifetime']['anchor']) => boolean;
}): PolicyBindingV1[] {
  const { proposal } = input;
  return input.document.statements
    .filter((statement): statement is PolicyBindingV1 => {
      if (
        statement.kind !== 'binding' ||
        statement.state === 'inactive' ||
        statement.operation !== proposal.operation ||
        (input.stage !== undefined && statement.stage !== input.stage)
      )
        return false;
      const lifetime = statement.lifetime;
      const anchor = lifetime.anchor;
      const userId = policyResourceUser(proposal.resource);
      const serverReview = isServerSecurityReviewBinding(statement);
      if (
        !serverReview &&
        (proposal.workspaceId === null
          ? userId === null ||
            anchor.owner.kind !== 'user' ||
            anchor.owner.userId !== userId ||
            anchor.kind !== 'user' ||
            anchor.id !== userId ||
            statement.participant.kind === 'agent'
          : anchor.owner.kind !== 'workspace' ||
            anchor.owner.workspaceId !== proposal.workspaceId ||
            (anchor.kind === 'turn' && anchor.id !== proposal.subject.process?.turnId) ||
            (anchor.kind === 'workspace' && anchor.id !== proposal.workspaceId))
      )
        return false;
      // The Server itself has no closeable Workspace/Turn anchor. Its exact admitted
      // reviewer still has the binding's expiry, scope and pinned accountability checks.
      if (!serverReview && !input.anchorCurrent(anchor)) return false;
      if (lifetime.notAfter && Date.parse(lifetime.notAfter) <= input.now) return false;
      if (statement.author.kind !== 'human') return false;
      if (!statementAuthorApplies(statement, input.authorCurrent)) return false;
      return policyScopeIncludesProposal(
        statement.scope,
        proposal,
        statement.mode,
        input.document.groups
      );
    })
    .sort((a, b) => a.order - b.order || compareCodeUnits(a.id, b.id));
}

/** Resolves the current accountable agent and its explicit domain through the existing Kernel. */
export function readPolicyAgentPrincipal(input: {
  document: PolicyDocumentV1;
  documentScope: PolicyDocumentScopeV1;
  participant: PolicyBindingV1['participant'];
  proposal: Pick<PolicyProposal, 'subject' | 'workspaceId' | 'resource'>;
  /** Semantic operation supplied by its native metadata/effect owner. */
  operation: string;
  authorCurrent: (userId: string) => boolean;
  anchorCurrent: (anchor: PolicyBindingV1['lifetime']['anchor']) => boolean;
  now: number;
}): PolicyAgentPrincipalV1 {
  const { participant, proposal } = input;
  if (participant.kind !== 'agent') throw new Error('An agent declaration is required.');
  const agents = input.document.statements.filter(
    (s): s is PolicyAgentPrincipalV1 => s.kind === 'agent-principal'
  );
  const root = agents.find((s) => s.agentId === participant.id);
  if (!root || policyDigest(root) !== participant.version)
    throw new Error('The pinned agent declaration is unavailable.');
  const seen = new Set<string>();
  let current = root;
  for (;;) {
    const anchor = current.lifetime.anchor;
    if (
      seen.has(current.agentId) ||
      agents.filter((s) => s.agentId === current.agentId).length !== 1 ||
      current.state !== 'active' ||
      current.responsibleHumanId !== root.responsibleHumanId ||
      current.author.kind !== 'human' ||
      current.authority.kind !== 'human' ||
      current.author.id !== current.authority.userId ||
      !input.authorCurrent(current.author.id) ||
      !input.authorCurrent(root.responsibleHumanId) ||
      current.lifetime.uses !== undefined ||
      (current.lifetime.notAfter && Date.parse(current.lifetime.notAfter) <= input.now) ||
      !(
        (anchor.owner.kind === 'server' && anchor.kind === 'server' && anchor.id === 'server') ||
        (anchor.owner.kind === 'workspace' &&
          anchor.owner.workspaceId === proposal.workspaceId &&
          ['workspace', 'turn'].includes(anchor.kind) &&
          (anchor.kind !== 'workspace' || anchor.id === proposal.workspaceId) &&
          (anchor.kind !== 'turn' || anchor.id === proposal.subject.process?.turnId))
      ) ||
      !input.anchorCurrent(anchor)
    )
      throw new Error('Current agent accountability is unavailable.');
    seen.add(current.agentId);
    const decision = evaluatePolicyKernel({
      subject: { principal: { kind: 'agent', id: current.agentId }, process: null },
      operation: input.operation,
      resource: proposal.resource,
      domain: { id: current.id, scope: current.scope },
      policy: {
        document: input.document,
        documentScope: input.documentScope,
        now: input.now,
        authorCurrent: input.authorCurrent,
        anchorCurrent: input.anchorCurrent,
      },
    });
    if (decision.effect !== 'allow')
      throw new Error('Current agent domain does not cover the proposal.');
    if (current.responsibility.kind === 'human') {
      if (current.responsibility.id !== root.responsibleHumanId)
        throw new Error('Agent terminal human differs.');
      return root;
    }
    const next = agents.find((s) => s.agentId === current.responsibility.id);
    if (!next) throw new Error('Agent responsibility chain is unavailable.');
    current = next;
  }
}

/** Exact, current human-authored Tool conditions; supply and baseline authority remain separate. */
export function selectHumanToolConditions(input: {
  readonly document: PolicyDocumentV1;
  readonly proposal: {
    readonly workspaceId: string;
    readonly serverId: string;
    readonly toolName: string;
    readonly sourceScope?: 'server' | 'workspace' | undefined;
    readonly subject: PolicyProposal['subject'];
    readonly restrictingPrincipals?: PolicyProposal['restrictingPrincipals'];
  };
  readonly now?: number;
}): HumanCondition[] {
  const { workspaceId, serverId, toolName } = input.proposal;
  return selectHumanConditions({
    ...input,
    workspaceId,
    principals: [input.proposal.subject.principal, ...(input.proposal.restrictingPrincipals ?? [])],
    action: 'tool.use',
    matches: (resource) =>
      matchesActionMember(resource, {
        workspaceId,
        sourceKind: 'mcp',
        sourceScope: input.proposal.sourceScope,
        sourceId: serverId,
        memberName: toolName,
      }),
  });
}

function matchesExactExternalAction(
  resource: z.infer<typeof PolicyResourceV1Schema>,
  target: ExactExternalActionTarget
): boolean {
  return (
    resource.kind === 'external-action' &&
    resource.workspaceId === target.workspaceId &&
    resource.actionOrigin === target.actionOrigin &&
    resource.connectionId === target.connectionId &&
    resource.actionId === target.actionId &&
    resource.actionVersion === target.actionVersion
  );
}

/** Match the literal member or its whole source. Legacy MCP rules have no catalog scope. */
function matchesActionMember(
  resource: z.infer<typeof PolicyResourceV1Schema>,
  member: Pick<PolicyActionResourceV1, 'workspaceId' | 'sourceKind' | 'sourceId' | 'memberName'> & {
    readonly sourceScope?: 'server' | 'workspace' | undefined;
  }
): boolean {
  if (resource.kind === 'mcp-tool')
    return (
      member.sourceKind === 'mcp' &&
      resource.workspaceId === member.workspaceId &&
      resource.serverId === member.sourceId &&
      resource.toolName === member.memberName
    );
  if (
    resource.kind !== 'action' ||
    resource.workspaceId !== member.workspaceId ||
    resource.sourceKind !== member.sourceKind ||
    resource.sourceId !== member.sourceId ||
    (resource.memberName !== null && resource.memberName !== member.memberName)
  )
    return false;
  if (resource.sourceKind === 'app') return true;
  if (!member.sourceScope) throw new Error('Policy requires the current Action catalog scope.');
  return resource.sourceScope === member.sourceScope;
}

/** Workspace and member conditions restrict the person, every issuer and the Worker independently. */
export function selectHumanActionConditions(input: {
  readonly document: PolicyDocumentV1;
  readonly workspaceId: string;
  readonly userIds: readonly string[];
  readonly action: ActionConditionRight;
  readonly member?: PolicyActionResourceV1 | undefined;
  readonly agentId?: string | undefined;
  readonly now?: number;
}): HumanCondition[] {
  const now = input.now ?? Date.now();
  const candidates = compiledPolicyDocument(input.document).workspaceActionConditions.get(
    `${input.workspaceId}\0${input.action}`
  );
  if (!candidates || candidates.length === 0) return [];
  const principals: PolicyProposal['subject']['principal'][] = input.userIds.map((id) => ({
    kind: 'human',
    id,
  }));
  if (input.agentId) principals.push({ kind: 'agent', id: input.agentId });
  const matched: HumanCondition[] = [];
  for (const entry of candidates) {
    if (entry.notAfterMs !== null && entry.notAfterMs <= now) continue;
    const { statement } = entry;
    if (
      statement.scope.subjects.some((subject) =>
        principals.some((principal) =>
          policySubjectMatchesPrincipal(subject, principal, input.document.groups)
        )
      ) &&
      statement.scope.resources.some(
        (resource) =>
          isWorkspaceContainer(resource, input.workspaceId) ||
          (input.member !== undefined && matchesActionMember(resource, input.member))
      )
    ) {
      matched.push(statement);
    }
  }
  return matched;
}

/**
 * Selects active, non-expired outside-write approval exception statements matching the exact
 * Workspace, Action origin, Connection, Action, version, individually named people, and current
 * Server administrator author (A-POL-93, ENG-SPC-RULES-1227).
 */
export function selectExternalActionWriteExceptions(input: {
  readonly document: PolicyDocumentV1;
  readonly target: ExactExternalActionTarget;
  /** Every person bound to the call (must all be individually named by the same exception statement). */
  readonly userIds: readonly string[];
  /** Current Server administrator eligibility check for the statement's author (A-POL-93). */
  readonly authorCurrent: (authorId: string) => boolean;
  readonly now?: number;
}): HumanCondition[] {
  const uniqueUserIds = [...new Set(input.userIds.filter((id) => id.length > 0))];
  if (uniqueUserIds.length === 0) return [];
  const now = input.now ?? Date.now();
  const key = [
    input.target.workspaceId,
    input.target.actionOrigin,
    input.target.connectionId,
    input.target.actionId,
    input.target.actionVersion,
  ].join('\0');
  const candidates = compiledPolicyDocument(input.document).externalActionWriteExceptions.get(key);
  if (!candidates || candidates.length === 0) return [];
  const matched: HumanCondition[] = [];
  for (const entry of candidates) {
    if (entry.notAfterMs !== null && entry.notAfterMs <= now) continue;
    const { statement } = entry;
    const [resource] = statement.scope.resources;
    if (!resource || !matchesExactExternalAction(resource, input.target)) continue;
    if (statement.author.kind !== 'human' || !input.authorCurrent(statement.author.id)) continue;
    if (
      uniqueUserIds.every((id) =>
        statement.scope.subjects.some((subject) => subject.kind === 'human' && subject.id === id)
      )
    ) {
      matched.push(statement);
    }
  }
  return matched;
}

/** One selection for every human condition: the owners differ only in the right and the resource. */
function selectHumanConditions(input: {
  readonly document: PolicyDocumentV1;
  readonly workspaceId: string;
  readonly principals: readonly PolicyProposal['subject']['principal'][];
  readonly action: string;
  readonly matches: (resource: z.infer<typeof PolicyResourceV1Schema>) => boolean;
  readonly now?: number;
}): HumanCondition[] {
  const now = input.now ?? Date.now();
  return input.document.statements.filter((statement): statement is HumanCondition => {
    if (
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.grant.kind !== 'ordinary' ||
      statement.authority.kind !== 'human' ||
      statement.author.kind !== 'human' ||
      !['prohibit', 'require_approval'].includes(statement.effect)
    )
      return false;
    const anchor = statement.lifetime.anchor;
    if (
      anchor.owner.kind !== 'workspace' ||
      anchor.owner.workspaceId !== input.workspaceId ||
      anchor.kind !== 'workspace' ||
      anchor.id !== input.workspaceId ||
      (statement.lifetime.notAfter && Date.parse(statement.lifetime.notAfter) <= now)
    )
      return false;
    return (
      statement.scope.subjects.some((subject) =>
        input.principals.some((principal) =>
          policySubjectMatchesPrincipal(subject, principal, input.document.groups)
        )
      ) &&
      (statement.scope.actions.includes(input.action) ||
        (input.action === 'tool.use' && statement.scope.resources[0]?.kind === 'action')) &&
      statement.scope.resources.some(input.matches)
    );
  });
}
