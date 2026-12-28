import {
  OPERATION_DEFINITIONS,
  type PolicyConfigurationWarning,
  type ProposeAdministrationConfigurationRequest,
  SHIPPED_CONTEXT_PRESETS,
  type ShippedContextPreset,
} from '@openkit/app-api-schemas';
import { OpenKitConfigSchema } from '@openkit/config-schema';
import {
  allocateEntityId,
  PolicyDigestV1Schema,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  type PolicyGroupV1,
  type PolicyPermissionScopeSubjectV1Schema,
  PolicyWriteProposalV1Schema,
  policySubjectMatchesPerson,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import {
  listUsableDeploymentAdminsOffMain,
  readCoreAuthorityOffMain,
} from '../auth/identity-storage.js';
import { readMcpToolSchemaSnapshotOffMain } from '../capability/gateway-storage.js';
import { parseJsoncObject } from '../config/jsonc.js';
import type { CoreMode } from '../config/mode.js';
import {
  type AsyncRuntimeConfigFileService,
  type RuntimeConfigFileService,
  RuntimeConfigFileServiceError,
  runtimeConfigCandidateRequiresRestart,
} from '../config/runtime-config-files.js';
import {
  OPENKIT_GENERATIVE_MCP_ID,
  OPENKIT_WORK_MCP_ID,
} from '../runtime/built-in-tool-servers.js';
import { OPENKIT_GENERATIVE_TOOLS } from '../runtime/openkit-generative-supply.js';
import { OPENKIT_WORK_TOOLS } from '../runtime/openkit-work-supply.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { compiledPolicyDigest } from './compiled-policy.js';
import {
  isPolicyRestriction,
  isServerUserProhibitionStatement,
  POLICY_ADMIN_LOCKOUT_REFUSAL,
  type PolicyStatement,
} from './default-policy.js';
import type { AuthorityDataRoot } from './operation-authorizer.js';
import {
  evaluateOwnedUserOperation,
  evaluateProductAuthorization,
  requireAdministratorOperation,
  requireCurrentDeploymentAdmin,
} from './operation-authorizer.js';
import { describeWorkerEnvironmentMaintenanceGrant } from './operations-agent-policy.js';
import {
  admitPolicyWriteOffMain,
  listWorkspacePermissionDecisionsOffMain,
  type PolicyDecisionBinding,
  PolicyPublicationRefusalError,
  type PolicyWorkspaceRequirement,
  recordProductPermissionDecision,
  type StoredPermissionDecisionRecord,
  toStoragePolicyActor,
} from './permission-decisions.js';
import { readActiveServerPolicyOffMain } from './policy-storage.js';
import {
  EMPTY_POLICY_DOCUMENT,
  groupWithoutSwitch,
  policyResourceUser,
  policyResourceWorkspace,
  preparePolicyDocument,
  retiredSwitchGroup,
  validatePolicyDocument,
} from './statements.js';
import {
  buildEvaluatedRulesOrUndefined,
  canPersonChangePolicy,
  evaluatedRulesOfKernelDecision,
  policyScopeContains,
} from './workspace-access.js';

/** Container kinds where each Policy right actually occurs across declared operations and routes. */
const POLICY_OPERATION_CONTAINERS: ReadonlyMap<
  string,
  ReadonlySet<'server' | 'user' | 'workspace'>
> = (() => {
  const containers = new Map<string, Set<'server' | 'user' | 'workspace'>>();
  const add = (operation: string, kind: 'server' | 'user' | 'workspace') => {
    let set = containers.get(operation);
    if (!set) {
      set = new Set();
      containers.set(operation, set);
    }
    set.add(kind);
  };
  for (const definition of Object.values(OPERATION_DEFINITIONS)) {
    const scopeKind = definition.scope.kind;
    const containerKind: 'server' | 'user' | 'workspace' =
      scopeKind === 'server' ? 'server' : scopeKind === 'user' ? 'user' : 'workspace';
    add(definition.policyOperation, containerKind);
  }
  // Public /v1/* routes evaluate llm.gateway.use on User/Workspace; internal Assistants & Administration evaluate turn.run and llm.gateway.use.
  for (const kind of ['server', 'user', 'workspace'] as const) add('llm.gateway.use', kind);
  for (const kind of ['server', 'user', 'workspace'] as const) add('turn.run', kind);
  add('runtime.launch', 'workspace');
  add('vault.use', 'workspace');
  return containers;
})();

/** Pre-loaded off-Main Workspace shadow evidence required to activate a shadow agent binding. */
export interface PolicyShadowEvidence {
  readonly auditEvents: readonly Awaited<ReturnType<typeof listWorkspaceAuditEvents>>[number][];
  readonly permissionDecisions: readonly StoredPermissionDecisionRecord[];
}

/** Loads prior shadow evidence off-Main for one Workspace before preparing agent activation. */
export async function readPolicyShadowEvidenceOffMain(
  dataRoot: string,
  workspaceId: string
): Promise<PolicyShadowEvidence> {
  const [auditEvents, permissionDecisions] = await Promise.all([
    listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER),
    listWorkspacePermissionDecisionsOffMain(dataRoot, workspaceId, CORE_CALLER),
  ]);
  return { auditEvents, permissionDecisions };
}

/** Only active restrictions constrain existing rights (A-POL-93). */
function isActiveRestriction(statement: PolicyStatement): boolean {
  return statement.state === 'active' && isPolicyRestriction(statement);
}

/** A self-targeted restriction may be strengthened, but not withdrawn or weakened by its subject. */
function preservesRestriction(
  before: PolicyStatement,
  after: PolicyStatement | undefined,
  beforeGroups?: readonly PolicyGroupV1[],
  afterGroups?: readonly PolicyGroupV1[]
): boolean {
  if (!after || !isActiveRestriction(after)) return false;
  const fixed = (statement: PolicyStatement) => {
    const {
      author: _author,
      authoredAt: _time,
      scope: _scope,
      lifetime: _lifetime,
      ...rest
    } = statement;
    return rest;
  };
  const bound = (value: string | number | undefined) =>
    value === undefined
      ? Number.POSITIVE_INFINITY
      : typeof value === 'string'
        ? Date.parse(value)
        : value;
  return (
    policyDigest(fixed(before)) === policyDigest(fixed(after)) &&
    policyScopeContains(after.scope, before.scope, afterGroups, beforeGroups) &&
    policyDigest(before.lifetime.anchor) === policyDigest(after.lifetime.anchor) &&
    bound(after.lifetime.notAfter) >= bound(before.lifetime.notAfter) &&
    bound(after.lifetime.uses) >= bound(before.lifetime.uses)
  );
}

/** The statement with which a person keeps one shipped context preset in a written Policy. */
function contextPresetStatement(
  id: ShippedContextPreset,
  userId: string,
  authoredAt: string
): PolicyStatement {
  const server = { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' };
  return {
    id: `context-preset.${id}`,
    kind: 'permission',
    state: 'active',
    effect: 'allow',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: userId },
    authority: { kind: 'human', userId },
    authoredAt,
    scope: {
      subjects: [{ kind: 'human', id: userId }],
      actions: ['workspace.configure'],
      resources: [
        { kind: 'container', container: { owner: server.owner, kind: 'context-preset', id } },
      ],
    },
    lifetime: { anchor: server },
  };
}

/** Which shipped presets the first Policy keeps as its own statements, and which end with it. */
function endShippedDefaults(document: PolicyDocumentV1): {
  readonly kept: ShippedContextPreset[];
  readonly ended: ShippedContextPreset[];
} {
  const isKept = (id: ShippedContextPreset) =>
    document.statements.some(
      (statement) =>
        statement.state === 'active' &&
        statement.scope.resources.some(
          (resource) =>
            resource.kind === 'container' &&
            resource.container.kind === 'context-preset' &&
            resource.container.id === id
        )
    );
  return {
    kept: SHIPPED_CONTEXT_PRESETS.filter(isKept),
    ended: SHIPPED_CONTEXT_PRESETS.filter((id) => !isKept(id)),
  };
}

/**
 * Describes the defaults that decide beside an empty Policy, for a person who is about to write the
 * first one. They are no part of the Policy, so the document stays as it is stored.
 */
export async function describeShippedDefaults(
  dataRoot: string,
  document: PolicyDocumentV1,
  userId: string
) {
  if (document.statements.length > 0) return null;
  const active = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
  if (active.initialized && !active.shippedDefaultsApply) return null;
  return {
    state: 'active' as const,
    note: 'Nobody has written a Policy, so OpenKit answers in private conversations and in conversations that all members of a Workspace see. The first applied Policy ends these defaults. The applied Policy keeps a default only when it includes the statement for it. Such a statement then belongs to the person who applies it, and ends when that person is no longer an administrator.',
    statements: SHIPPED_CONTEXT_PRESETS.map((id) =>
      contextPresetStatement(id, userId, new Date().toISOString())
    ),
  };
}

/** Native preparation preserves unrelated server configuration and stamps the real author off Main. */
export async function preparePolicyConfiguration(input: {
  readonly request: Extract<ProposeAdministrationConfigurationRequest, { targetFamily: 'policy' }>;
  readonly actor: Actor;
  readonly mode: CoreMode;
  readonly coreDb: AuthorityDataRoot;
  readonly files: {
    readonly readFile: (
      id: string
    ) =>
      | ReturnType<RuntimeConfigFileService['readFile']>
      | ReturnType<AsyncRuntimeConfigFileService['readFile']>;
    readonly validate: (
      input: Parameters<RuntimeConfigFileService['validate']>[0]
    ) =>
      | ReturnType<RuntimeConfigFileService['validate']>
      | ReturnType<AsyncRuntimeConfigFileService['validate']>;
  };
  readonly candidate?: z.infer<typeof PolicyWriteProposalV1Schema>;
  readonly loadedPolicy: unknown;
  readonly store?: unknown;
  readonly readMcpToolNames?: (
    workspaceId: string,
    serverId: string
  ) => Promise<readonly { readonly name: string }[] | undefined>;
  readonly shadowEvidenceByWorkspace?: Readonly<Record<string, PolicyShadowEvidence>> | undefined;
}) {
  requireAdministratorOperation(input.coreDb, input.actor, 'workspace.configure');
  const active = await readActiveServerPolicyOffMain(input.coreDb.dataRoot, CORE_CALLER);
  const read = await input.files.readFile('server.jsonc');
  const raw = parseJsoncObject(read.content, 'server.jsonc');
  let currentDocument: PolicyDocumentV1;
  if (active.initialized && active.headRevisionId && active.document) {
    if (active.headRevisionId !== input.request.expectedRevision) {
      throw new RuntimeConfigFileServiceError(
        'config_revision_conflict',
        'Policy configuration base revision changed.',
        409
      );
    }
    currentDocument = validatePolicyDocument(active.document);
  } else {
    if (read.file.revision !== input.request.expectedRevision)
      throw new RuntimeConfigFileServiceError(
        'config_revision_conflict',
        'Policy configuration base revision changed.',
        409
      );
    const config = OpenKitConfigSchema.parse(raw);
    currentDocument = validatePolicyDocument(config.policy?.mediation ?? EMPTY_POLICY_DOCUMENT);
    if (
      compiledPolicyDigest(currentDocument) !==
      compiledPolicyDigest(validatePolicyDocument(input.loadedPolicy ?? EMPTY_POLICY_DOCUMENT))
    )
      throw new RuntimeConfigFileServiceError(
        'policy_reload_required',
        'Policy file and loaded revision differ.',
        409
      );
  }
  const proposed = PolicyDocumentV1Schema.parse(input.request.changes.proposed);
  // The investigation agent needs a responsible person, so it starts with the first Policy that a
  // person writes. After a write took effect it is not added again, also when somebody removed it.
  const isEmpty = currentDocument.statements.length === 0;
  const shipped = active.initialized ? active.shippedDefaultsApply && isEmpty : isEmpty;
  const reviewed = !shipped;
  if (
    !reviewed &&
    !proposed.statements.some(
      (statement) =>
        statement.kind === 'agent-principal' && statement.agentId === 'security-investigation'
    )
  )
    proposed.statements.push({
      id: 'security-investigation',
      kind: 'agent-principal',
      state: 'active',
      author: { kind: 'human', id: input.actor.userId },
      authoredAt: new Date().toISOString(),
      authority: { kind: 'human', userId: input.actor.userId },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
      agentId: 'security-investigation',
      creator: { kind: 'human', id: input.actor.userId },
      responsibleHumanId: input.actor.userId,
      responsibility: { kind: 'human', id: input.actor.userId },
      scope: {
        subjects: [{ kind: 'agent', id: 'security-investigation' }],
        actions: [
          'administration.configuration.read',
          'administration.schema.read',
          'administration.configuration.propose',
          'worker-environment.list',
          'worker-environment.status',
          'nanohost.runtime-target',
        ],
        resources: [
          {
            kind: 'container',
            container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
          },
        ],
      },
    });
  const changed = proposed.statements.find((statement) => {
    const previous = currentDocument.statements.find(({ id }) => id === statement.id);
    return (
      !previous ||
      effectivePolicyStatementDigest(previous, currentDocument) !==
        effectivePolicyStatementDigest(statement, proposed)
    );
  });
  // Revalidation uses the exact immutable candidate's server-stamped authorship,
  // rather than making application manufacture a new statement version.
  const authoredAt = input.candidate && changed ? changed.authoredAt : new Date().toISOString();
  const prepared = preparePolicyDocument({
    current: currentDocument,
    proposed,
    userId: input.actor.userId,
    now: authoredAt,
  });
  const shippedDefaults = shipped ? endShippedDefaults(prepared.document) : undefined;
  if (prepared.classification === 'unchanged' && !shipped)
    throw new RuntimeConfigFileServiceError(
      'configuration_changes_required',
      'Policy changes are required.',
      409
    );
  const changedIds = new Set([...prepared.diff.added, ...prepared.diff.changed]);
  for (const statement of prepared.document.statements) {
    const group = changedIds.has(statement.id) ? groupWithoutSwitch(statement) : null;
    if (group)
      throw new RuntimeConfigFileServiceError(
        'policy_switch_not_offered',
        `The group "${group}" has no switch, because Core ends and recovers the work of agents through it. Leave the statement "${statement.id}" out.`,
        409
      );
    const retired = changedIds.has(statement.id) ? retiredSwitchGroup(statement) : null;
    if (retired)
      throw new RuntimeConfigFileServiceError(
        'policy_switch_not_offered',
        `The group "${retired.group}" is retired; use "${retired.closes}" instead. Remove the statement "${statement.id}" to clear the old switch.`,
        409
      );
  }
  const replacedIds = new Set([...prepared.diff.changed, ...prepared.diff.removed]);
  // E10's complete-diff ceiling includes the old constraint that a candidate removes or weakens.
  const priorRestrictions = currentDocument.statements.filter(
    (statement) =>
      replacedIds.has(statement.id) &&
      isActiveRestriction(statement) &&
      !preservesRestriction(
        statement,
        prepared.document.statements.find((candidate) => candidate.id === statement.id),
        currentDocument.groups,
        prepared.document.groups
      )
  );
  for (const previous of priorRestrictions) {
    // currentDocument is validator-admitted; only exact removal gets the recovery exception.
    const removesExposureControl =
      prepared.diff.removed.includes(previous.id) &&
      previous.kind === 'permission' &&
      previous.scope.resources.some(
        (resource) =>
          resource.kind === 'container' && resource.container.kind === 'route-group-switch'
      );
    if (
      previous.scope.subjects.some((subject) =>
        policySubjectMatchesPerson(subject, input.actor.userId, currentDocument.groups)
      ) &&
      !removesExposureControl
    )
      throw new Error('Policy authors cannot widen their own authority.');
  }
  const planWarnings: { readonly code: string; readonly message: string }[] = [];
  const affected = [
    ...prepared.document.statements.filter(
      (statement) =>
        changedIds.has(statement.id) &&
        statement.state !== 'inactive' &&
        // Adding a prohibition grants no effect or disclosure; current policy.write still applies.
        (statement.kind !== 'permission' || statement.effect === 'allow')
    ),
    ...priorRestrictions,
  ];
  for (const statement of affected) {
    if (
      statement.kind === 'permission' &&
      statement.grant.kind === 'worker-environment-maintenance'
    ) {
      if (
        statement.author.id !== input.actor.userId ||
        evaluateProductAuthorization(
          input.coreDb,
          input.actor,
          { kind: 'server' },
          'api.call',
          true
        ).effect !== 'allow'
      )
        throw new Error('Worker maintenance requires the writer’s current activation authority.');
      planWarnings.push({
        code: 'worker_environment_maintenance_grant',
        message: describeWorkerEnvironmentMaintenanceGrant(
          statement.lifetime.anchor.id,
          statement.grant.agentOperations
        ),
      });
      continue;
    }
    // Finite maintenance and Goal delegation retain their dedicated authority owners.
    if (
      statement.kind !== 'binding' &&
      !(statement.kind === 'permission' && statement.grant.kind === 'ordinary')
    )
      continue;
    const scopes =
      statement.kind === 'binding'
        ? [statement.scope, statement.inputDisclosure]
        : [statement.scope];
    for (const scope of scopes) {
      for (const resource of scope.resources) {
        const userId = policyResourceUser(resource);
        const workspaceId = policyResourceWorkspace(resource);
        for (const operation of scope.actions) {
          const kernel = userId
            ? evaluateOwnedUserOperation(input.coreDb, input.actor, userId, operation, true)
            : workspaceId
              ? evaluateProductAuthorization(
                  input.coreDb,
                  input.actor,
                  { kind: 'workspace', workspaceId },
                  operation,
                  true
                )
              : resource.kind === 'container' && resource.container.owner.kind === 'server'
                ? evaluateProductAuthorization(
                    input.coreDb,
                    input.actor,
                    { kind: 'server' },
                    // The closed native grant delegates only this fixed Core consumer;
                    // its human author must own actual Server configuration authority.
                    resource.container.kind === 'containment-template' &&
                      operation === 'security.containment'
                      ? 'workspace.configure'
                      : operation,
                    true
                  )
                : null;
          if (kernel?.effect !== 'allow')
            throw new Error(
              statement.kind === 'binding'
                ? 'Policy binding input authority is unavailable.'
                : 'Policy mutation exceeds current resource authority.'
            );
        }
      }
    }
  }
  // Restrictions may precede discovery. Their exact-name uncertainty belongs to the confirmed candidate, not a grant.
  const readMcpTools =
    input.readMcpToolNames ??
    (async (workspaceId: string, serverId: string) => {
      try {
        const snapshot = (await readMcpToolSchemaSnapshotOffMain(input.coreDb.dataRoot, {
          kind: 'current',
          workspaceId,
          catalogEntryId: serverId,
          pinnedSchemaSnapshotId: null,
        })) as { readonly tools?: readonly { readonly name: string }[] } | null;
        return snapshot?.tools;
      } catch {
        return undefined;
      }
    });
  const warnings: PolicyConfigurationWarning[] = [];
  const changedToolConditions = new Set([...prepared.diff.added, ...prepared.diff.changed]);
  for (const statement of prepared.document.statements) {
    if (
      !changedToolConditions.has(statement.id) ||
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.grant.kind !== 'ordinary' ||
      statement.authority.kind !== 'human'
    )
      continue;
    for (const resource of statement.scope.resources) {
      if (resource.kind !== 'mcp-tool') continue;
      const tools =
        resource.serverId === OPENKIT_WORK_MCP_ID
          ? OPENKIT_WORK_TOOLS
          : resource.serverId === OPENKIT_GENERATIVE_MCP_ID
            ? OPENKIT_GENERATIVE_TOOLS
            : await readMcpTools(resource.workspaceId, resource.serverId);
      if (!tools?.some((tool) => tool.name === resource.toolName)) {
        if (statement.effect !== 'prohibit' && statement.effect !== 'require_approval')
          throw new RuntimeConfigFileServiceError(
            'policy_mcp_tool_unobserved',
            'MCP Tool has no admitted schema observation.',
            409
          );
        const subjectsLabel = statement.scope.subjects
          .map((subject: z.infer<typeof PolicyPermissionScopeSubjectV1Schema>) =>
            subject.kind === 'human'
              ? `User ${subject.id} (and work acting for them)`
              : subject.kind === 'group'
                ? `Group ${subject.id} (and work acting for its members)`
                : subject.kind === 'agent'
                  ? `Agent ${subject.id}`
                  : `Turn ${subject.turnId} in Thread ${subject.threadId}`
          )
          .join(', ');
        const message = `MCP Tool ${resource.serverId}/${resource.toolName} has not been observed in Workspace ${resource.workspaceId}; the statement applies to ${subjectsLabel} when a Tool with this exact name is exposed.`;
        if (
          !warnings.some(
            (warning) =>
              warning.workspaceId === resource.workspaceId &&
              warning.serverId === resource.serverId &&
              warning.toolName === resource.toolName &&
              warning.message === message
          )
        )
          warnings.push({
            code: 'mcp_tool_unobserved',
            workspaceId: resource.workspaceId,
            serverId: resource.serverId,
            toolName: resource.toolName,
            message,
          });
      }
    }
  }

  // Goal statements are projections of one joint Plan approval. Their owner
  // publishes and withdraws them; an unrelated Server candidate must preserve them.
  const currentGoals = currentDocument.statements.filter(
    (statement) => statement.kind === 'delegation'
  );
  const proposedGoals = prepared.document.statements.filter(
    (statement) => statement.kind === 'delegation'
  );
  if (
    currentGoals.length !== proposedGoals.length ||
    currentGoals.some(
      (previous) =>
        !proposedGoals.some(
          (statement) =>
            statement.id === previous.id && policyDigest(statement) === policyDigest(previous)
        )
    )
  )
    throw new RuntimeConfigFileServiceError(
      'policy_goal_owner_required',
      'Goal-domain changes require their Goal owner.',
      409
    );

  // Activation is a distinct human decision over previously observed exact shadow bytes.
  for (const binding of prepared.document.statements) {
    if (
      binding.kind !== 'binding' ||
      binding.participant.kind !== 'agent' ||
      binding.state !== 'active'
    )
      continue;
    // E9 Security Review only restricts the final Kernel result; it is not an agent approver.
    // Its unavailable decision route escalates instead of using the ordinary agent loop.
    if (
      binding.participant.id === 'security-review' &&
      binding.lifetime.anchor.owner.kind === 'server' &&
      binding.lifetime.anchor.kind === 'server' &&
      binding.lifetime.anchor.id === 'server' &&
      binding.mode === 'gate' &&
      binding.stage === 'decide' &&
      binding.failure === 'escalate-to-human'
    )
      continue;
    const previous = currentDocument.statements.find((s) => s.id === binding.id);
    if (
      previous &&
      effectivePolicyStatementDigest(previous, currentDocument) ===
        effectivePolicyStatementDigest(binding, prepared.document)
    )
      continue;
    const content = (value: typeof binding) => {
      const { state: _state, author: _author, authoredAt: _time, ...rest } = value;
      return rest;
    };
    if (
      previous?.kind !== 'binding' ||
      previous.state !== 'shadow' ||
      effectivePolicyStatementDigest(content(previous), currentDocument) !==
        effectivePolicyStatementDigest(content(binding), prepared.document)
    )
      throw new RuntimeConfigFileServiceError(
        'policy_shadow_evidence_required',
        'Agent activation requires exact prior shadow evidence.',
        409
      );
    const anchor = binding.lifetime.anchor;
    if (anchor.owner.kind !== 'workspace')
      throw new RuntimeConfigFileServiceError(
        'policy_shadow_evidence_required',
        'Agent activation requires exact prior shadow evidence.',
        409
      );
    const workspaceId = anchor.owner.workspaceId;
    const shadowEvidence =
      input.shadowEvidenceByWorkspace?.[workspaceId] ??
      (await readPolicyShadowEvidenceOffMain(input.coreDb.dataRoot, workspaceId));
    const previousDigest = effectivePolicyStatementDigest(previous, currentDocument);
    const completed = shadowEvidence.permissionDecisions.some(
      (decision) =>
        decision.mediation?.role === 'gate' &&
        decision.mediation.binding?.id === previous.id &&
        decision.mediation.binding.digest === previousDigest &&
        shadowEvidence.auditEvents.some(
          (event) =>
            event.id === decision.auditEventId &&
            event.permissionDecisionId === decision.decisionId &&
            event.policyInvocation?.outcome === 'completed' &&
            event.policyInvocation.binding.digest === previousDigest &&
            event.policyInvocation.policyRevision === decision.policySnapshotId
        )
    );
    if (!completed)
      throw new RuntimeConfigFileServiceError(
        'policy_shadow_evidence_required',
        'Agent activation requires exact prior shadow evidence.',
        409
      );
  }

  // Standard e (A-POL-39, A-POL-75): restrictions bind administrators too, but a Policy change
  // must leave at least one currently usable administrator able to change Policy.
  const hasServerProhibition = prepared.document.statements.some(isServerUserProhibitionStatement);
  if (hasServerProhibition) {
    const nowMs = Date.now();
    const serverMode = input.mode === 'server';
    const usableAdmins = await listUsableDeploymentAdminsOffMain(input.coreDb.dataRoot, {
      serverMode,
    });
    const serverPolicy = { document: prepared.document, now: nowMs };
    if (!usableAdmins.some((admin) => canPersonChangePolicy({ ...admin, serverPolicy }))) {
      throw new RuntimeConfigFileServiceError(
        'policy_no_administrator_left',
        POLICY_ADMIN_LOCKOUT_REFUSAL,
        409
      );
    }
  }

  if ((prepared.document.groups?.length ?? 0) > 0) {
    const groups = prepared.document.groups ?? [];
    const memberIds = [...new Set(groups.flatMap((group) => group.members))];
    if (memberIds.length > 0) {
      const { authority } = await readCoreAuthorityOffMain(input.coreDb.dataRoot, {
        dataRoot: input.coreDb.dataRoot,
        mode: 'none',
        extraUserIds: memberIds,
      });
      const inactiveOrUnknownCount = memberIds.filter(
        (id) => !authority.users[id]?.active || authority.users[id]?.kind === null
      ).length;
      if (inactiveOrUnknownCount > 0) {
        planWarnings.push({
          code: 'policy_group_unknown_members',
          message: `${inactiveOrUnknownCount} member ${inactiveOrUnknownCount === 1 ? 'ID' : 'IDs'} in Policy groups ${inactiveOrUnknownCount === 1 ? 'does' : 'do'} not match any active user account.`,
        });
      }
    }
    const emptyGroupIds = new Set(
      groups.filter((group) => group.members.length === 0).map((group) => group.id)
    );
    if (emptyGroupIds.size > 0) {
      const referencedEmptyGroups = new Set<string>();
      for (const statement of prepared.document.statements) {
        if (
          statement.kind !== 'permission' ||
          statement.state !== 'active' ||
          (statement.effect !== 'prohibit' && statement.effect !== 'require_approval')
        )
          continue;
        for (const subject of statement.scope.subjects) {
          if (subject.kind === 'group' && emptyGroupIds.has(subject.id)) {
            referencedEmptyGroups.add(subject.id);
          }
        }
      }
      if (referencedEmptyGroups.size > 0) {
        const count = referencedEmptyGroups.size;
        planWarnings.push({
          code: 'policy_group_empty',
          message: `${count} active Policy ${count === 1 ? 'group has' : 'groups have'} no members and ${count === 1 ? 'matches' : 'match'} nobody until members are added.`,
        });
      }
    }
  }
  for (const statement of prepared.document.statements) {
    if (!changedIds.has(statement.id) || !isServerUserProhibitionStatement(statement)) continue;
    for (const resource of statement.scope.resources) {
      if (resource.kind !== 'container' || resource.container.kind === 'server') continue;
      const containerKind = resource.container.kind;
      if (containerKind !== 'user' && containerKind !== 'workspace') continue;
      for (const action of statement.scope.actions) {
        const validKinds = POLICY_OPERATION_CONTAINERS.get(action);
        if (validKinds && !validKinds.has(containerKind)) {
          planWarnings.push({
            code: 'policy_restriction_ineffective_scope',
            message: `Statement "${statement.id}" restricts "${action}" on a ${containerKind} container, where "${action}" does not occur.`,
          });
        }
      }
    }
  }

  const proposal = PolicyWriteProposalV1Schema.parse({
    schemaVersion: 1,
    proposer: { kind: 'human', id: input.actor.userId },
    rationale: input.request.changes.rationale,
    baseRevision: policyDigest(currentDocument),
    proposed: prepared.document,
    validation: 'valid',
  });
  if (input.candidate && policyDigest(input.candidate) !== policyDigest(proposal))
    throw new RuntimeConfigFileServiceError(
      'configuration_candidate_conflict',
      'Policy candidate changed during revalidation.',
      409
    );
  const nextPolicy = {
    ...(raw.policy as Record<string, unknown> | undefined),
    mediation: prepared.document,
  };
  const content = `${JSON.stringify({ ...raw, policy: nextPolicy }, null, 2)}\n`;
  if (active.initialized && active.headRevisionId) {
    const plan = {
      status: 'valid' as const,
      changes: [],
      warnings: [...warnings.map(({ code, message }) => ({ code, message })), ...planWarnings],
    };
    return {
      warnings,
      ...(shippedDefaults ? { shippedDefaults } : {}),
      plan,
      current: {
        read: {
          ...read,
          file: { ...read.file, revision: active.headRevisionId },
        },
        value: currentDocument,
      },
      changes: { proposed: prepared.document, rationale: input.request.changes.rationale },
      before: currentDocument,
      after: prepared.document,
      content,
      policyProposal: proposal,
      restartRequired: false,
    };
  }
  const validation = await input.files.validate({
    files: [{ id: 'server.jsonc', content }],
    mode: 'safe',
  });
  if (!validation.valid)
    throw new RuntimeConfigFileServiceError(
      'configuration_validation_failed',
      'Policy configuration validation failed.',
      409
    );
  // Reuse the native validation plan's warning channel without making it part of Policy authority.
  validation.plan.warnings.push(
    ...warnings.map(({ code, message }) => ({ code, message })),
    ...planWarnings
  );
  return {
    warnings,
    ...(shippedDefaults ? { shippedDefaults } : {}),
    plan: validation.plan,
    current: { read, value: currentDocument },
    changes: { proposed: prepared.document, rationale: input.request.changes.rationale },
    before: currentDocument,
    after: prepared.document,
    content,
    policyProposal: proposal,
    restartRequired: runtimeConfigCandidateRequiresRestart(validation.plan),
  };
}

export async function admitGovernedPolicyWrite(input: {
  readonly coreDb: AuthorityDataRoot;
  readonly actor: Actor;
  readonly candidate: { readonly artifactId: string; readonly contentDigest: string };
  readonly proposal: z.infer<typeof PolicyWriteProposalV1Schema>;
  readonly requestId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly expectedReviewedGeneration: string;
  readonly serverMode?: boolean | undefined;
  readonly loadedPolicyDocument: PolicyDocumentV1;
  readonly affectedWorkspaces?: readonly PolicyWorkspaceRequirement[] | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly decisionId: string;
  readonly approval: {
    readonly proposalDigest: string;
    readonly policyRevision: string;
    readonly authorizationRevision: string;
  };
  readonly binding: PolicyDecisionBinding;
  readonly reviewedGeneration: string;
  readonly expiresAtMs: number | null;
}> {
  const parsedGeneration = PolicyDigestV1Schema.safeParse(input.expectedReviewedGeneration);
  if (!parsedGeneration.success) {
    throw new PolicyPublicationRefusalError(
      'policy_generation_conflict',
      'Governed Policy admission requires the original confirmed reviewedGeneration.',
      409,
      { cause: parsedGeneration.error }
    );
  }
  const decisionId = allocateEntityId('pd');
  return admitPolicyWriteOffMain(
    input.coreDb.dataRoot,
    {
      actor: toStoragePolicyActor(input.actor),
      serverMode: input.serverMode ?? input.actor.kind !== 'local',
      loadedPolicyDocument: input.loadedPolicyDocument,
      proposedDocument: input.proposal.proposed,
      baseRevision: input.proposal.baseRevision,
      proposedRevision: policyDigest(input.proposal.proposed),
      decisionId,
      candidateArtifactId: input.candidate.artifactId,
      proposalDigest: input.candidate.contentDigest,
      requestId: input.requestId,
      threadId: input.threadId,
      turnId: input.turnId,
      expectedReviewedGeneration: parsedGeneration.data,
      ...(input.affectedWorkspaces && input.affectedWorkspaces.length > 0
        ? { affectedWorkspaces: [...input.affectedWorkspaces] }
        : {}),
    },
    { signal: input.signal }
  );
}

/** Records the current human admission before the existing file writer can persist Policy. */
export async function recordPolicyWriteDecision(input: {
  readonly coreDb: AuthorityDataRoot;
  readonly actor: Actor;
  readonly candidate: { readonly artifactId: string; readonly contentDigest: string };
  readonly proposal: z.infer<typeof PolicyWriteProposalV1Schema>;
  readonly requestId: string;
  readonly threadId: string;
  readonly turnId: string;
}) {
  // The same current authority owns both preparation and the post-publication check.
  const currentAuthorization = () => {
    const administrator = requireCurrentDeploymentAdmin(input.coreDb, input.actor);
    const kernel = evaluateProductAuthorization(
      input.coreDb,
      input.actor,
      { kind: 'server' },
      'workspace.configure',
      true
    );
    return {
      kernel,
      authorizationRevision: policyDigest({
        administrator,
        credentialKind: input.actor.kind,
        operation: 'workspace.configure',
        kernel,
      }),
    };
  };
  const { kernel, authorizationRevision } = currentAuthorization();
  const policyRevision = input.proposal.baseRevision;
  const approval = {
    proposalDigest: input.candidate.contentDigest,
    policyRevision,
    authorizationRevision,
  };
  const subject = {
    principal: { kind: 'human' as const, id: input.actor.userId },
    onBehalfOf: null,
    actor: { kind: 'user' as const, id: input.actor.userId },
    process: null,
    credentialKind: input.actor.kind,
    responsibleHumanId: input.actor.userId,
  };
  const decisionId = allocateEntityId('pd');
  const evaluatedRules = buildEvaluatedRulesOrUndefined(evaluatedRulesOfKernelDecision(kernel));
  await recordProductPermissionDecision({
    coreDb: input.coreDb,
    decisionId,
    ownerScope: 'server',
    action: 'workspace.configure',
    result: kernel.effect,
    reasonCode: kernel.effect === 'allow' ? 'granted' : 'not_granted',
    policyEngineVersion: 'nanocore-policy:v1',
    policySnapshotId: policyRevision,
    subjectSummary: {
      principal: subject.principal,
      responsibleHumanId: subject.responsibleHumanId,
    },
    resourceSummary: {
      kind: 'policy',
      policyRevision: policyDigest(input.proposal.proposed),
      candidateArtifactId: input.candidate.artifactId,
    },
    contextSummary: {
      operation: 'policy.write',
      requestId: input.requestId,
      threadId: input.threadId,
      turnId: input.turnId,
    },
    enforcementPoint: 'policy.write@decide',
    ...(evaluatedRules !== undefined ? { evaluatedRules } : {}),
    mediation: {
      operation: 'policy.write',
      stage: 'decide',
      proposalDigest: approval.proposalDigest,
      authorizationRevision: approval.authorizationRevision,
      subject,
      role: 'final',
      kernel: { effect: kernel.effect, reason: kernel.reasons[0]?.code ?? 'not_granted' },
      invocations: [],
      consumedStatements: [],
    },
    auditActor: subject.actor,
  });
  if (kernel.effect !== 'allow') throw new Error('Policy write was not granted.');
  if (currentAuthorization().authorizationRevision !== authorizationRevision)
    throw new Error('Policy write was not granted.');
  return { decisionId, approval };
}
