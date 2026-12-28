import { z } from 'zod';
import {
  AgentIdSchema,
  ArtifactIdSchema,
  AuditEventIdSchema,
  AutomationIdSchema,
  CapabilityCallIdSchema,
  PermissionDecisionIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';

// Frozen attribution core: live Actor wire changes cannot redefine retained Policy v1.
const PolicyActorV1Schema = z.union([
  z.object({ kind: z.literal('user'), id: UserIdSchema }),
  z.object({
    kind: z.enum(['agent', 'integration', 'system']),
    id: z.string().min(1),
    responsibleUserId: UserIdSchema.nullable(),
  }),
  z.object({
    kind: z.literal('automation'),
    id: AutomationIdSchema,
    responsibleUserId: UserIdSchema.nullable(),
  }),
]);

/** Exact content identity, independent of authored selectors and protocol versions. */
export const PolicyDigestV1Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
/** Native operation stages; a completed observation cannot veto a released effect. */
export const PolicyStageV1Schema = z.enum(['propose', 'decide', 'commit', 'completed']);
/** Pre-stable participant modes; post-success reactions have no contract here. */
export const PolicyModeV1Schema = z.enum(['observe', 'advise', 'gate', 'transform']);
/** A scope owner supplies identity, never permission by itself. */
export const PolicyOwnerV1Schema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('server') }).strict(),
  z.object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }).strict(),
  z.object({ kind: z.literal('user'), userId: UserIdSchema }).strict(),
]);
/** Container kinds stay with their native owners; unsupported meanings cannot activate. */
export const PolicyContainerV1Schema = z
  .object({
    owner: PolicyOwnerV1Schema,
    kind: z.string().min(1),
    id: z.string().min(1),
  })
  .strict()
  .superRefine((container, context) => {
    const schema =
      container.kind === 'turn'
        ? TurnIdSchema
        : container.kind === 'thread'
          ? ThreadIdSchema
          : container.kind === 'workspace'
            ? WorkspaceIdSchema
            : container.kind === 'user'
              ? UserIdSchema
              : container.kind === 'quarantine'
                ? AuditEventIdSchema
                : null;
    if (schema && !schema.safeParse(container.id).success)
      context.addIssue({
        code: 'custom',
        path: ['id'],
        message: 'Invalid native container identity.',
      });
    if (container.kind === 'quarantine' && container.owner.kind !== 'server')
      context.addIssue({
        code: 'custom',
        path: ['owner'],
        message: 'Quarantine anchors belong to the Server.',
      });
  });
/** Scope and lifetime are independent; once is uses one, not a second lifetime kind. */
export const PolicyLifetimeV1Schema = z
  .object({
    anchor: PolicyContainerV1Schema,
    notAfter: z.iso.datetime({ offset: true }).optional(),
    uses: z.number().int().positive().optional(),
  })
  .strict();
/** A principal is the evaluated identity; an ActorRef records who actually acted. */
export const PolicyPrincipalV1Schema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('human'), id: UserIdSchema }).strict(),
  z.object({ kind: z.literal('agent'), id: AgentIdSchema }).strict(),
]);
/** An exact execution selector can restrict a process, but never author or receive a grant. */
export const PolicyProcessSelectorV1Schema = z
  .object({
    kind: z.literal('process'),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
  })
  .strict();
/** Maximum number of authored Policy groups in one Policy document. */
export const POLICY_MAX_GROUPS = 256;
/** Maximum number of User IDs inside a single Policy group. */
export const POLICY_GROUP_MAX_MEMBERS = 1024;
/** Maximum total memberships summed across all groups in one Policy document. */
export const POLICY_DOCUMENT_MAX_GROUP_MEMBERSHIPS = 4096;
/** Stable authored identifier for one Policy group inside a Policy document. */
export const PolicyGroupIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);
/** Named group of human User IDs authored inside a Policy document for restrictions only. */
export const PolicyGroupV1Schema = z
  .object({
    id: PolicyGroupIdSchema,
    members: z.array(UserIdSchema).max(POLICY_GROUP_MAX_MEMBERS),
  })
  .strict()
  .superRefine((group, context) => {
    if (new Set(group.members).size !== group.members.length) {
      context.addIssue({
        code: 'custom',
        path: ['members'],
        message: `Policy group "${group.id}" members must be unique.`,
      });
    }
  });
/** Restrict-only subject selector naming a group defined in the same Policy document. */
export const PolicyGroupSelectorV1Schema = z
  .object({
    kind: z.literal('group'),
    id: PolicyGroupIdSchema,
  })
  .strict();
/** Scope subjects include restrict-only process selectors without changing principal identity. */
export const PolicyScopeSubjectV1Schema = z.discriminatedUnion('kind', [
  ...PolicyPrincipalV1Schema.options,
  PolicyProcessSelectorV1Schema,
]);
/** Permission statement scope subjects also allow restrict-only group selectors. */
export const PolicyPermissionScopeSubjectV1Schema = z.discriminatedUnion('kind', [
  ...PolicyPrincipalV1Schema.options,
  PolicyProcessSelectorV1Schema,
  PolicyGroupSelectorV1Schema,
]);
/** Shared Action identity domains for Policy, authored catalogs and the App API. */
export const WorkspaceMcpServerIdSchema = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const WorkspaceMcpToolNameSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value === value.trim(), 'MCP tool names must not have outer whitespace.');
export const ConnectorIdSchema = WorkspaceMcpServerIdSchema.max(128);
export const ConnectorDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const ActionIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** Stable use restriction. Only explicit null includes all current and future members. */
const actionSource = {
  kind: z.literal('action'),
  workspaceId: WorkspaceIdSchema,
};
const sourceScope = z.enum(['server', 'workspace']);
export const PolicyActionResourceV1Schema = z.discriminatedUnion('sourceKind', [
  z.strictObject({
    ...actionSource,
    sourceKind: z.literal('connector'),
    sourceScope,
    sourceId: ConnectorIdSchema,
    memberName: ActionIdSchema.nullable(),
  }),
  z.strictObject({
    ...actionSource,
    sourceKind: z.literal('mcp'),
    sourceScope,
    sourceId: WorkspaceMcpServerIdSchema,
    memberName: WorkspaceMcpToolNameSchema.nullable(),
  }),
  z.strictObject({
    ...actionSource,
    sourceKind: z.literal('app'),
    sourceId: z.string().min(1).max(128),
    memberName: ActionIdSchema.nullable(),
  }),
]);
export type PolicyActionResourceV1 = z.infer<typeof PolicyActionResourceV1Schema>;

/** The exact exception binds a canonical Connection digest, never a local Connection label. */
const exactBinding = {
  kind: z.literal('external-action'),
  workspaceId: WorkspaceIdSchema,
  connectionId: ConnectorDigestSchema,
  actionVersion: ConnectorDigestSchema,
};
export const PolicyExternalActionResourceV1Schema = z.discriminatedUnion('actionOrigin', [
  z.strictObject({
    ...exactBinding,
    actionOrigin: z.literal('connector'),
    actionId: ActionIdSchema,
  }),
  z.strictObject({
    ...exactBinding,
    actionOrigin: z.literal('mcp'),
    actionId: WorkspaceMcpToolNameSchema,
  }),
]);
/** Native resource selectors are explicit, rather than inferred from a path or operation. */
const scopedResource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('container'), container: PolicyContainerV1Schema }).strict(),
  z
    .object({
      kind: z.literal('mcp-tool'),
      workspaceId: WorkspaceIdSchema,
      serverId: z.string().min(1),
      toolName: z.string().min(1),
    })
    .strict(),
  PolicyExternalActionResourceV1Schema,
]);
export const PolicyResourceV1Schema = z.discriminatedUnion('kind', [
  ...scopedResource.options,
  PolicyActionResourceV1Schema,
]);
/** Exact external Action resource selector type. */
export type PolicyExternalActionResourceV1 = z.infer<typeof PolicyExternalActionResourceV1Schema>;
/** An empty selector set matches nothing; omission never means every subject or resource. */
export const PolicyScopeV1Schema = z
  .object({
    subjects: z.array(PolicyScopeSubjectV1Schema).min(1),
    actions: z.array(z.string().min(1)).min(1),
    resources: z.array(scopedResource).min(1),
  })
  .strict();
/** Permission scope accepts restrict-only group subjects alongside human, agent, and process selectors. */
export const PolicyPermissionScopeV1Schema = z
  .object({
    subjects: z.array(PolicyPermissionScopeSubjectV1Schema).min(1),
    actions: z.array(z.string().min(1)).min(1),
    resources: z.array(PolicyResourceV1Schema).min(1),
  })
  .strict();
/** Stable statement identity and exact content version; unrelated edits do not renew uses. */
export const PolicyStatementReferenceV1Schema = z
  .object({
    id: z.string().min(1),
    digest: PolicyDigestV1Schema,
  })
  .strict();
/** Attribution to a human root or an exact current delegation is mandatory. */
export const PolicyAuthorityV1Schema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('human'), userId: UserIdSchema }).strict(),
  z.object({ kind: z.literal('delegation'), statement: PolicyStatementReferenceV1Schema }).strict(),
]);
/** Closed binding failure dispositions; neutral continuation never grants authority. */
export const PolicyFailureV1Schema = z.enum(['escalate-to-human', 'continue', 'error']);
const statementFields = {
  id: z.string().min(1),
  author: PolicyPrincipalV1Schema,
  authority: PolicyAuthorityV1Schema,
  authoredAt: z.iso.datetime({ offset: true }),
  scope: PolicyScopeV1Schema,
  lifetime: PolicyLifetimeV1Schema,
};
/** Fixed I16 contracts for v1; unsupported transform has no replacement contract. */
export const POLICY_MODE_CONTRACTS_V1 = {
  observe: { input: 'mcp-tool-summary-v1', output: 'observation-v1' },
  advise: { input: 'mcp-tool-summary-v1', output: 'advice-v1' },
  gate: { input: 'mcp-tool-summary-v1', output: 'gate-v1' },
} as const;
/** Reference-only input for joined Core operations; material and material fingerprints are excluded. */
export const POLICY_OPERATION_REFERENCE_INPUT_V1 = 'operation-reference-summary-v1' as const;
/** A binding is a Policy statement, not a participant-owned registration. */
export const PolicyBindingV1Schema = z
  .object({
    ...statementFields,
    kind: z.literal('binding'),
    state: z.enum(['inactive', 'shadow', 'active']),
    operation: z.string().min(1),
    stage: PolicyStageV1Schema,
    mode: PolicyModeV1Schema,
    participant: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('deterministic'),
          id: z.string().min(1),
          version: PolicyDigestV1Schema,
        })
        .strict(),
      z
        .object({ kind: z.literal('agent'), id: AgentIdSchema, version: PolicyDigestV1Schema })
        .strict(),
    ]),
    inputDisclosure: PolicyScopeV1Schema,
    order: z.number().int().nonnegative(),
    timeoutMs: z.number().int().min(1).max(60_000),
    failure: PolicyFailureV1Schema.default('escalate-to-human'),
    circuit: z
      .object({
        failures: z.number().int().min(1).max(100),
        recoveryAfterMs: z.number().int().min(1).max(3_600_000),
      })
      .strict(),
  })
  .strict()
  .superRefine((binding, context) => {
    if (binding.failure === 'continue' && (binding.mode === 'gate' || binding.mode === 'transform'))
      context.addIssue({
        code: 'custom',
        path: ['failure'],
        message: 'Decisive modes cannot continue after failure.',
      });
  });
/** Exact native endpoint spelling; URL normalization cannot widen a maintenance target. */
const PolicyMaintenanceHostV1Schema = z.string().refine((value) => {
  try {
    if (
      !value.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) &&
      !(value.startsWith('[') && value.endsWith(']'))
    )
      return false;
    const url = new URL(`https://${value}`);
    return (
      url.hostname === value &&
      url.host === value &&
      url.pathname === '/' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}, 'Expected an exact canonical host.');

/** Finite Git targets retain their native paths without glob or normalization aliases. */
const PolicyMaintenanceRepositoryV1Schema = z
  .string()
  .refine(
    (value) =>
      /^\/(?:[A-Za-z0-9_~.-]+\/)*[A-Za-z0-9_~.-]+$/.test(value) &&
      value.split('/').every((segment) => segment !== '.' && segment !== '..'),
    'Expected a canonical exact repository path.'
  );

/** Binary bounds describe native absolute paths, never a caller-selected command name. */
const PolicyMaintenanceBinaryV1Schema = z
  .string()
  .refine(
    (value) =>
      value.startsWith('/') &&
      [...value].every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127
      ) &&
      !value.split('/').some((segment) => segment === '.' || segment === '..') &&
      !value.includes('//') &&
      !value.endsWith('/'),
    'Expected a canonical absolute binary path.'
  );

const sharedPolicyGrantSchemas = [
  z.object({ kind: z.literal('ordinary') }).strict(),
  z.object({ kind: z.literal('agent-process'), agentId: AgentIdSchema }).strict(),
  z
    .object({
      kind: z.literal('worker-git-read-maintenance'),
      networkGrantId: z.string().min(1),
      host: PolicyMaintenanceHostV1Schema,
      port: z.number().int().min(1).max(65_535),
      protocol: z.literal('rest'),
      repositoryPaths: z
        .array(PolicyMaintenanceRepositoryV1Schema)
        .min(1)
        .refine(
          (values) => new Set(values).size === values.length,
          'Repository paths must be unique.'
        ),
      binaries: z
        .array(PolicyMaintenanceBinaryV1Schema)
        .min(1)
        .refine((values) => new Set(values).size === values.length, 'Binaries must be unique.'),
      validFrom: z.iso.datetime({ precision: 3 }),
    })
    .strict(),
] as const;

export const WorkerMaintenanceAgentOperationsSchema = z
  .array(
    z.enum([
      'status',
      'image-diff',
      'failed-step',
      'server-knowledge',
      'propose-server-knowledge-finding',
    ])
  )
  .min(1)
  .refine((values) => new Set(values).size === values.length, 'Agent operations must be unique.')
  .meta({ uniqueItems: true });

/** Native grant constraints extend the shared scope without another subject or expiry. */
export const PolicyGrantV1Schema = z.discriminatedUnion('kind', [
  ...sharedPolicyGrantSchemas,
  z.strictObject({
    kind: z.literal('worker-environment-maintenance'),
    agentOperations: WorkerMaintenanceAgentOperationsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('repair.model-call'),
    scope: z.literal('server'),
    unit: z.literal('model-call'),
    window: z.literal('utc-day'),
    limit: z.number().int().positive().default(10),
  }),
]);
const permissionDescription =
  'Finite maintenance permissions require lifetime.notAfter; validFrom precedes it. Use canonical Zod validation for cross-field rules.';

/** Permission conditions include the existing approval-required Tool rule. */
export const PolicyPermissionV1Schema = z
  .object({
    ...statementFields,
    scope: PolicyPermissionScopeV1Schema,
    kind: z.literal('permission'),
    state: z.enum(['inactive', 'active']),
    effect: z.enum(['allow', 'prohibit', 'require_approval']),
    grant: PolicyGrantV1Schema,
  })
  .strict()
  .superRefine((statement, context) => {
    if (statement.grant.kind === 'worker-git-read-maintenance' && !statement.lifetime.notAfter)
      context.addIssue({
        code: 'custom',
        path: ['lifetime', 'notAfter'],
        message: 'Finite native grants require their statement expiry.',
      });
    if (
      statement.grant.kind === 'worker-git-read-maintenance' &&
      statement.lifetime.notAfter &&
      Date.parse(statement.grant.validFrom) >= Date.parse(statement.lifetime.notAfter)
    )
      context.addIssue({
        code: 'custom',
        path: ['lifetime', 'notAfter'],
        message: 'Maintenance validity must be a nonempty finite interval.',
      });
  })
  .describe(permissionDescription);
/** A managed boundary adds a required Policy class without granting any subject a right. */
export const PolicyManagedBoundaryV1Schema = z
  .object({
    ...statementFields,
    kind: z.literal('managed-boundary'),
    state: z.enum(['inactive', 'active']),
    scope: z
      .object({
        subjects: z.array(PolicyPrincipalV1Schema).length(0),
        actions: z.array(z.string().min(1)).length(0),
        resources: z.array(scopedResource).min(1),
      })
      .strict(),
  })
  .strict();
/** The authenticated intent command names the whole Goal (null) or a card subtree. */
export const PolicyDelegationV1Schema = z
  .object({
    ...statementFields,
    kind: z.literal('delegation'),
    state: z.enum(['inactive', 'active']),
    delegate: PolicyPrincipalV1Schema,
    purpose: z.literal('goal-domain'),
    source: z
      .object({
        workspaceId: WorkspaceIdSchema,
        goalId: z.string().min(1).max(160),
        intentRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        commandRequestId: RequestIdSchema,
        rootCardId: z.string().min(1).max(160).nullable(),
      })
      .strict(),
  })
  .strict();
/** Human-approved identity/accountability only; native admission supplies current domain authority. */
export const PolicyAgentPrincipalV1Schema = z
  .object({
    ...statementFields,
    kind: z.literal('agent-principal'),
    state: z.enum(['inactive', 'active']),
    agentId: AgentIdSchema,
    creator: PolicyPrincipalV1Schema,
    responsibleHumanId: UserIdSchema,
    responsibility: PolicyPrincipalV1Schema,
  })
  .strict();
/** Transient agent-only assessment; existing invocation evidence retains only its digest. */
export const PolicyAgentGateOutputV1Schema = z
  .object({
    decision: z.enum(['allow', 'deny', 'escalate']),
    risk: z.string().min(1).max(2000),
    authorizationAssessment: z.string().min(1).max(2000),
    rationale: z.string().min(1).max(2000),
  })
  .strict();
function refinePolicyDocumentGroupsAndStatements(
  document: {
    readonly groups?: readonly z.infer<typeof PolicyGroupV1Schema>[] | undefined;
    readonly statements: readonly (
      | z.infer<typeof PolicyBindingV1Schema>
      | z.infer<typeof PolicyPermissionV1Schema>
      | z.infer<typeof PolicyDelegationV1Schema>
      | z.infer<typeof PolicyManagedBoundaryV1Schema>
      | z.infer<typeof PolicyAgentPrincipalV1Schema>
    )[];
  },
  context: z.RefinementCtx
): void {
  const groupIds = new Set<string>();
  let totalMemberships = 0;
  for (const [index, group] of (document.groups ?? []).entries()) {
    if (groupIds.has(group.id)) {
      context.addIssue({
        code: 'custom',
        path: ['groups', index, 'id'],
        message: `Duplicate Policy group id "${group.id}".`,
      });
    }
    groupIds.add(group.id);
    totalMemberships += group.members.length;
  }
  if (totalMemberships > POLICY_DOCUMENT_MAX_GROUP_MEMBERSHIPS) {
    context.addIssue({
      code: 'custom',
      path: ['groups'],
      message: `Policy document group memberships cannot exceed ${POLICY_DOCUMENT_MAX_GROUP_MEMBERSHIPS} in total.`,
    });
  }
  if (new Set(document.statements.map(({ id }) => id)).size !== document.statements.length)
    context.addIssue({
      code: 'custom',
      path: ['statements'],
      message: 'Statement selectors must be unique.',
    });
  const maintenanceTuples = new Set<string>();
  for (const [index, statement] of document.statements.entries()) {
    const allowsGroupSubject =
      statement.kind === 'permission' &&
      (statement.effect === 'prohibit' || statement.effect === 'require_approval');
    const scopes =
      statement.kind === 'binding'
        ? [
            { field: 'scope' as const, subjects: statement.scope.subjects },
            { field: 'inputDisclosure' as const, subjects: statement.inputDisclosure.subjects },
          ]
        : [{ field: 'scope' as const, subjects: statement.scope.subjects }];
    for (const { field, subjects } of scopes) {
      for (const [subjectIndex, subject] of subjects.entries()) {
        if (subject.kind !== 'group') continue;
        if (!allowsGroupSubject) {
          context.addIssue({
            code: 'custom',
            path: ['statements', index, field, 'subjects', subjectIndex],
            message:
              'Group subjects are only permitted in prohibit or require_approval permission statements.',
          });
        }
        if (!groupIds.has(subject.id)) {
          context.addIssue({
            code: 'custom',
            path: ['statements', index, field, 'subjects', subjectIndex, 'id'],
            message: `Policy statement "${statement.id}" references unknown group "${subject.id}".`,
          });
        }
      }
    }
    if (statement.kind !== 'permission' || statement.grant.kind !== 'worker-git-read-maintenance')
      continue;
    const subject = statement.scope.subjects[0];
    const resource = statement.scope.resources[0];
    const key = JSON.stringify([subject, resource, statement.grant.networkGrantId]);
    if (maintenanceTuples.has(key))
      context.addIssue({
        code: 'custom',
        path: ['statements', index],
        message:
          'Maintenance statements must have unique responsible-human, Agent and grant tuples.',
      });
    maintenanceTuples.add(key);
  }
}

/** Shared authored Policy collection; resolved revision is its canonical content digest. */
export const PolicyDocumentV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    groups: z.array(PolicyGroupV1Schema).max(POLICY_MAX_GROUPS).optional(),
    statements: z.array(
      z.union([
        PolicyBindingV1Schema,
        PolicyPermissionV1Schema,
        PolicyDelegationV1Schema,
        PolicyManagedBoundaryV1Schema,
        PolicyAgentPrincipalV1Schema,
      ])
    ),
  })
  .strict()
  .superRefine(refinePolicyDocumentGroupsAndStatements);
/** Workspace resource access keeps its settled authored document shape. */
export const WorkspaceResourcePolicyDocumentV1Schema = PolicyDocumentV1Schema.safeExtend({
  statements: z.array(
    z.union([
      PolicyBindingV1Schema,
      PolicyPermissionV1Schema.safeExtend({
        grant: z.discriminatedUnion('kind', sharedPolicyGrantSchemas),
      }).describe(permissionDescription),
      PolicyDelegationV1Schema,
      PolicyManagedBoundaryV1Schema,
      PolicyAgentPrincipalV1Schema,
    ])
  ),
});

/** Exact admitted process; direct human requests explicitly have no Turn. */
export const PolicySubjectV1Schema = z
  .object({
    /** Direct Task mediation names the selected Worker Agent. */
    principal: PolicyPrincipalV1Schema,
    /** The original delegating human, or null for standing authority. */
    onBehalfOf: UserIdSchema.nullable(),
    actor: PolicyActorV1Schema,
    process: z
      .object({ workspaceId: WorkspaceIdSchema, threadId: ThreadIdSchema, turnId: TurnIdSchema })
      .strict()
      .nullable(),
    credentialKind: z.enum(['local', 'session', 'token', 'worker-package']),
    responsibleHumanId: UserIdSchema,
  })
  .strict();
/** References keep invocations with their existing PermissionDecision or Audit owner. */
export const PolicyInvocationReferenceV1Schema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('decision'), id: PermissionDecisionIdSchema }).strict(),
  z.object({ kind: z.literal('audit'), id: AuditEventIdSchema }).strict(),
]);
/** Kernel results remain separate from participant and combined product results. */
export const PolicyKernelResultV1Schema = z
  .object({
    effect: z.enum(['allow', 'deny']),
    reason: z.string().min(1),
  })
  .strict();
/** Retained Policy envelope on the existing PermissionDecision family. */
export const PolicyDecisionV1Schema = z
  .object({
    operation: z.string().min(1),
    stage: PolicyStageV1Schema,
    proposalDigest: PolicyDigestV1Schema,
    authorizationRevision: PolicyDigestV1Schema,
    subject: PolicySubjectV1Schema,
    role: z.enum(['gate', 'final']),
    binding: PolicyStatementReferenceV1Schema.optional(),
    kernel: PolicyKernelResultV1Schema.nullable().optional(),
    invocations: z.array(PolicyInvocationReferenceV1Schema),
    consumedStatements: z.array(PolicyStatementReferenceV1Schema),
  })
  .strict()
  .superRefine((decision, context) => {
    if (decision.role === 'gate' && !decision.binding)
      context.addIssue({
        code: 'custom',
        path: ['binding'],
        message: 'Gate decision requires its binding.',
      });
    if (decision.role === 'final' && decision.kernel === undefined)
      context.addIssue({
        code: 'custom',
        path: ['kernel'],
        message: 'Final decision requires the actual Kernel result or explicit unavailability.',
      });
    if (decision.role === 'gate' && decision.kernel !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['kernel'],
        message: 'A participant cannot claim a Kernel result.',
      });
    if (decision.consumedStatements.length && decision.kernel?.effect !== 'allow')
      context.addIssue({
        code: 'custom',
        path: ['consumedStatements'],
        message: 'Consumption requires an actual Kernel allow.',
      });
    if (decision.role !== 'final' && decision.consumedStatements.length)
      context.addIssue({
        code: 'custom',
        path: ['consumedStatements'],
        message: 'Only final combined allow consumes uses.',
      });
  });
/** Safe invocation evidence carries content identities, never unrestricted input/output bodies. */
export const PolicyInvocationV1Schema = z
  .object({
    binding: PolicyStatementReferenceV1Schema,
    operation: z.string().min(1),
    stage: PolicyStageV1Schema,
    mode: PolicyModeV1Schema,
    policyRevision: PolicyDigestV1Schema,
    authorizationRevision: PolicyDigestV1Schema,
    proposalDigest: PolicyDigestV1Schema,
    subject: PolicySubjectV1Schema,
    participant: z.object({ id: z.string().min(1), version: PolicyDigestV1Schema }).strict(),
    inputDigest: PolicyDigestV1Schema,
    outputDigest: PolicyDigestV1Schema.nullable(),
    outcome: z.enum([
      'completed',
      'unavailable',
      'timeout',
      'open-circuit',
      'malformed',
      'error',
      'stale',
    ]),
    startedAt: z.iso.datetime({ offset: true }),
    completedAt: z.iso.datetime({ offset: true }),
    capabilityCallId: CapabilityCallIdSchema.nullable(),
  })
  .strict();
/** Approval pins the exact candidate and authority rather than approving a mutable selector. */
export const PolicyApprovalBindingV1Schema = z
  .object({
    proposalDigest: PolicyDigestV1Schema,
    policyRevision: PolicyDigestV1Schema,
    authorizationRevision: PolicyDigestV1Schema,
  })
  .strict();
/** Policy proposals use the existing immutable configuration candidate Artifact. */
export const PolicyWriteProposalV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    proposer: PolicyPrincipalV1Schema,
    rationale: z.string().min(1),
    baseRevision: PolicyDigestV1Schema,
    proposed: PolicyDocumentV1Schema,
    validation: z.enum(['valid', 'invalid']),
  })
  .strict();
/** Application outcome separates persistence and activation across their existing effect domains. */
export const PolicyWriteOutcomeV1Schema = z
  .object({
    candidate: z
      .object({
        artifactId: ArtifactIdSchema,
        version: z.number().int().positive(),
        digest: PolicyDigestV1Schema,
      })
      .strict(),
    decider: PolicyPrincipalV1Schema,
    decidedAt: z.iso.datetime({ offset: true }),
    approval: PolicyApprovalBindingV1Schema,
    validation: z.enum(['valid', 'invalid']),
    persistedRevision: PolicyDigestV1Schema.nullable(),
    activeRevision: PolicyDigestV1Schema.nullable(),
    outcome: z.enum(['validation-failed', 'persisted', 'active', 'failed', 'unknown']),
  })
  .strict();

/** Maximum number of evaluated Policy rules recorded on one PermissionDecision row. */
export const POLICY_EVALUATED_RULES_MAX_ENTRIES = 64;

/** Authored Policy document that supplied one evaluated rule. */
export const PolicyDocumentScopeV1Schema = z.enum(['server', 'workspace']);
/** Role of one evaluated authored rule in producing a PermissionDecision. */
export const PolicyEvaluatedRuleRoleV1Schema = z.enum(['decided', 'matched']);

/** One evaluated authored Policy statement recorded on a PermissionDecision row. */
export const PolicyEvaluatedRuleV1Schema = z
  .object({
    document: PolicyDocumentScopeV1Schema,
    statementId: z.string().min(1),
    digest: PolicyDigestV1Schema,
    role: PolicyEvaluatedRuleRoleV1Schema,
  })
  .strict();

/** Bounded, versioned list of authored Policy statements evaluated for one PermissionDecision. */
export const PolicyEvaluatedRulesV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    entries: z.array(PolicyEvaluatedRuleV1Schema).max(POLICY_EVALUATED_RULES_MAX_ENTRIES),
    truncated: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.truncated && value.entries.length !== POLICY_EVALUATED_RULES_MAX_ENTRIES) {
      context.addIssue({
        code: 'custom',
        path: ['truncated'],
        message: `Truncated evaluated rule lists must contain exactly ${POLICY_EVALUATED_RULES_MAX_ENTRIES} entries.`,
      });
    }
    const seen = new Set<string>();
    for (const [index, entry] of value.entries.entries()) {
      const key = JSON.stringify([entry.document, entry.statementId]);
      if (seen.has(key)) {
        context.addIssue({
          code: 'custom',
          path: ['entries', index],
          message: 'Evaluated rule entries must be unique per document and statementId.',
        });
      }
      seen.add(key);
    }
  });

/** Shared v1 statement shapes; native owners alone decide current activation. */
export type PolicyDocumentV1 = z.infer<typeof PolicyDocumentV1Schema>;
/** One versioned binding from the authored Policy collection. */
export type PolicyBindingV1 = z.infer<typeof PolicyBindingV1Schema>;
/** Typed retained final or participant permission evidence. */
export type PolicyDecisionV1 = z.infer<typeof PolicyDecisionV1Schema>;
/** Typed retained non-secret participant evidence. */
export type PolicyInvocationV1 = z.infer<typeof PolicyInvocationV1Schema>;

/** One accountable native agent declaration in the existing Policy owner. */
export type PolicyAgentPrincipalV1 = z.infer<typeof PolicyAgentPrincipalV1Schema>;
/** Named human group authored in a Policy document. */
export type PolicyGroupV1 = z.infer<typeof PolicyGroupV1Schema>;
/** Restrict-only group subject selector referencing a group in the same Policy document. */
export type PolicyGroupSelectorV1 = z.infer<typeof PolicyGroupSelectorV1Schema>;
/** One subject selector in a non-permission Policy statement scope. */
export type PolicyScopeSubjectV1 = z.infer<typeof PolicyScopeSubjectV1Schema>;
/** One subject selector in a permission Policy statement scope (including restrict-only groups). */
export type PolicyPermissionScopeSubjectV1 = z.infer<typeof PolicyPermissionScopeSubjectV1Schema>;
/** Authored Policy document scope for an evaluated rule entry. */
export type PolicyDocumentScopeV1 = z.infer<typeof PolicyDocumentScopeV1Schema>;
/** Role of an evaluated rule entry. */
export type PolicyEvaluatedRuleRoleV1 = z.infer<typeof PolicyEvaluatedRuleRoleV1Schema>;
/** One evaluated rule entry recorded on a PermissionDecision. */
export type PolicyEvaluatedRuleV1 = z.infer<typeof PolicyEvaluatedRuleV1Schema>;
/** Bounded evaluated rule list recorded on a PermissionDecision. */
export type PolicyEvaluatedRulesV1 = z.infer<typeof PolicyEvaluatedRulesV1Schema>;

const frozenGroupMemberSets = new WeakMap<
  readonly PolicyGroupV1[],
  ReadonlyMap<string, ReadonlySet<string>>
>();

/**
 * Returns an O(1) `ReadonlySet` of members for `groupId`, caching the index only when `groups`
 * and every group's member array are frozen so in-place mutation can never serve stale results.
 * Fails closed when `groupId` is absent from `groups`.
 */
export function policyGroupMemberSet(
  groups: readonly PolicyGroupV1[] | undefined,
  groupId: string
): ReadonlySet<string> {
  if (!groups) throw new Error(`Policy statement references unknown group "${groupId}".`);
  let index = frozenGroupMemberSets.get(groups);
  if (!index) {
    const built = new Map<string, ReadonlySet<string>>();
    for (const group of groups) {
      built.set(group.id, new Set(group.members));
    }
    if (
      Object.isFrozen(groups) &&
      groups.every((group) => Object.isFrozen(group) && Object.isFrozen(group.members))
    ) {
      frozenGroupMemberSets.set(groups, built);
    }
    index = built;
  }
  const members = index.get(groupId);
  if (!members) throw new Error(`Policy statement references unknown group "${groupId}".`);
  return members;
}

/**
 * Single owner of Policy group membership lookup: fails closed if a statement names a group that
 * is absent from the evaluated document.
 */
export function policyGroupMembers(
  groups: readonly PolicyGroupV1[] | undefined,
  groupId: string
): readonly string[] {
  const group = groups?.find((candidate) => candidate.id === groupId);
  if (!group) throw new Error(`Policy statement references unknown group "${groupId}".`);
  return group.members;
}

/**
 * Single owner of human-to-subject matching across Policy evaluation, self-widening checks,
 * lockout prevention, Tool/Action conditions, and Sandbox sharing parity.
 */
export function policySubjectMatchesPerson(
  selector: PolicyPermissionScopeSubjectV1,
  userId: string,
  groups: readonly PolicyGroupV1[] | undefined
): boolean {
  if (selector.kind === 'human') return selector.id === userId;
  if (selector.kind === 'group') return policyGroupMemberSet(groups, selector.id).has(userId);
  return false;
}

/** Matches one Policy scope subject against an evaluated human or agent principal. */
export function policySubjectMatchesPrincipal(
  selector: PolicyPermissionScopeSubjectV1,
  principal: z.infer<typeof PolicyPrincipalV1Schema>,
  groups: readonly PolicyGroupV1[] | undefined
): boolean {
  if (principal.kind === 'human') return policySubjectMatchesPerson(selector, principal.id, groups);
  return selector.kind === 'agent' && selector.id === principal.id;
}

/** Expands group selectors into concrete human subjects for scope containment checks. */
export function expandPolicyScopeSubjects(
  subjects: readonly PolicyPermissionScopeSubjectV1[],
  groups: readonly PolicyGroupV1[] | undefined
): readonly Exclude<PolicyPermissionScopeSubjectV1, PolicyGroupSelectorV1>[] {
  const expanded: Exclude<PolicyPermissionScopeSubjectV1, PolicyGroupSelectorV1>[] = [];
  for (const subject of subjects) {
    if (subject.kind === 'group') {
      for (const id of policyGroupMemberSet(groups, subject.id)) {
        expanded.push({ kind: 'human', id });
      }
      continue;
    }
    expanded.push(subject);
  }
  return expanded;
}

/**
 * Deduplicates, deterministically sorts (keeping deciding rules before matched rules), and bounds
 * evaluated Policy rules for storage on one PermissionDecision row.
 */
export function buildPolicyEvaluatedRules(
  input: readonly PolicyEvaluatedRuleV1[]
): PolicyEvaluatedRulesV1 {
  const byKey = new Map<string, PolicyEvaluatedRuleV1>();
  for (const raw of input) {
    const entry = PolicyEvaluatedRuleV1Schema.parse(raw);
    const key = JSON.stringify([entry.document, entry.statementId]);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, entry);
      continue;
    }
    if (existing.digest !== entry.digest) {
      throw new Error(
        `Conflicting evaluated rule digests for ${entry.document}:${entry.statementId}.`
      );
    }
    if (existing.role !== 'decided' && entry.role === 'decided') {
      byKey.set(key, entry);
    }
  }
  const sorted = [...byKey.values()].sort((left, right) => {
    if (left.role !== right.role) return left.role === 'decided' ? -1 : 1;
    if (left.document !== right.document) return left.document < right.document ? -1 : 1;
    return left.statementId < right.statementId ? -1 : left.statementId > right.statementId ? 1 : 0;
  });
  const truncated = sorted.length > POLICY_EVALUATED_RULES_MAX_ENTRIES;
  return {
    schemaVersion: 1,
    entries: truncated ? sorted.slice(0, POLICY_EVALUATED_RULES_MAX_ENTRIES) : sorted,
    truncated,
  };
}
