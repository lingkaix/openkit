import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as protocol from '../index.js';
import {
  POLICY_DOCUMENT_MAX_GROUP_MEMBERSHIPS,
  POLICY_GROUP_MAX_MEMBERS,
  POLICY_MAX_GROUPS,
  POLICY_MODE_CONTRACTS_V1,
  PolicyAgentGateOutputV1Schema,
  PolicyAgentPrincipalV1Schema,
  PolicyBindingV1Schema,
  PolicyDecisionV1Schema,
  PolicyDelegationV1Schema,
  PolicyDocumentV1Schema,
  PolicyGrantV1Schema,
  PolicyInvocationV1Schema,
  PolicyLifetimeV1Schema,
  PolicyScopeV1Schema,
  PolicyWriteOutcomeV1Schema,
  PolicyWriteProposalV1Schema,
  policyGroupMemberSet,
  WorkspaceResourcePolicyDocumentV1Schema,
} from './policy-v1.js';

const userId = 'usr_00000000-0000-7000-8000-000000000001';
const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const turnId = 'tu_00000000-0000-7000-8000-000000000001';
const threadId = 'th_00000000-0000-7000-8000-000000000001';
const digest = `sha256:${'1'.repeat(64)}`;
const principal = { kind: 'human', id: userId };
const anchor = { owner: { kind: 'workspace', workspaceId }, kind: 'turn', id: turnId };
const scope = {
  subjects: [principal],
  actions: ['tool.use'],
  resources: [{ kind: 'mcp-tool', workspaceId, serverId: 'issues', toolName: 'read' }],
};
const binding = {
  kind: 'binding',
  id: 'review-issues',
  author: principal,
  authority: { kind: 'human', userId },
  authoredAt: '2026-10-18T00:00:00Z',
  scope,
  lifetime: { anchor, uses: 1 },
  state: 'active',
  operation: 'mcp.call-tool',
  stage: 'decide',

  mode: 'gate',
  participant: { kind: 'deterministic', id: 'test-review', version: digest },

  inputDisclosure: scope,

  order: 0,
  timeoutMs: 50,
  circuit: { failures: 2, recoveryAfterMs: 100 },
};

describe('retained Policy version-one contracts', () => {
  it('retains scope-owned non-grant Thread boundaries and exact Agent-process permissions', () => {
    const owner = { kind: 'workspace', workspaceId };
    const resource = { kind: 'container', container: { owner, kind: 'thread', id: threadId } };
    const envelope = {
      author: principal,
      authority: { kind: 'human', userId },
      authoredAt: binding.authoredAt,
      state: 'active',
      lifetime: { anchor: { owner, kind: 'workspace', id: workspaceId } },
    };
    const boundary = {
      ...envelope,
      kind: 'managed-boundary',
      id: 'managed-thread',
      scope: { subjects: [], actions: [], resources: [resource] },
    };
    const permission = {
      ...envelope,
      kind: 'permission',
      id: 'exact-worker',
      scope: { subjects: [principal], actions: ['thread.read'], resources: [resource] },
      effect: 'allow',
      grant: { kind: 'agent-process', agentId: 'registered-worker' },
    };
    for (const effect of ['allow', 'prohibit']) {
      const statements = [boundary, { ...permission, effect }];
      expect(PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements }).statements).toEqual(
        statements
      );
    }
    for (const change of [{ grant: { kind: 'ordinary' } }, { scope: permission.scope }])
      expect(
        PolicyDocumentV1Schema.safeParse({
          schemaVersion: 1,
          statements: [{ ...boundary, ...change }],
        }).success
      ).toBe(false);
    expect(PolicyGrantV1Schema.safeParse({ kind: 'agent-process', agentId: '' }).success).toBe(
      false
    );
    expect(
      PolicyGrantV1Schema.safeParse({ kind: 'agent-process', agentId: 'registered-worker', userId })
        .success
    ).toBe(false);
  });

  const container = { owner: { kind: 'server' }, kind: 'agent', id: 'registered-worker' };
  const grant = { kind: 'worker-environment-maintenance' };
  const maintenanceStatement = {
    kind: 'permission',
    id: 'upkeep',
    author: principal,
    authority: { kind: 'human', userId },
    authoredAt: binding.authoredAt,
    state: 'active',
    effect: 'allow',
    scope: {
      subjects: [principal],
      actions: ['worker-environment.maintenance-apply'],
      resources: [{ kind: 'container', container }],
    },
    lifetime: { anchor: container },
    grant,
  };
  it('admits Worker environment maintenance only in Server Policy with no grant options', () => {
    const document = { schemaVersion: 1, statements: [maintenanceStatement] };
    expect(PolicyDocumentV1Schema.parse(document)).toEqual(document);
    expect(WorkspaceResourcePolicyDocumentV1Schema.safeParse(document).success).toBe(false);
    for (const extra of [{ source: 'other' }, { allowPrerelease: true }, { agentOperations: [] }])
      expect(PolicyGrantV1Schema.safeParse({ ...grant, ...extra }).success).toBe(false);
  });

  it('keeps autonomous operations absent unless the maintenance grant names a nonempty unique subset', () => {
    const document = (permission: unknown) => ({
      schemaVersion: 1,
      statements: [{ ...maintenanceStatement, grant: permission }],
    });
    expect(PolicyDocumentV1Schema.parse(document(grant))).toStrictEqual(document(grant));
    const subset = { ...grant, agentOperations: ['status', 'failed-step'] };
    expect(PolicyDocumentV1Schema.parse(document(subset))).toStrictEqual(document(subset));
    expect(WorkspaceResourcePolicyDocumentV1Schema.safeParse(document(subset)).success).toBe(false);
    for (const agentOperations of [[], ['status', 'status'], ['status', 'activate']]) {
      expect(
        PolicyDocumentV1Schema.safeParse(document({ ...grant, agentOperations })).success
      ).toBe(false);
    }
  });

  it('retains scope-owned finite Git constraints with sole statement expiry and Agent identity', () => {
    const container = { owner: { kind: 'server' }, kind: 'agent', id: 'registered-worker' };
    const statement = {
      kind: 'permission',
      id: 'finite-git-read',
      author: principal,
      authority: { kind: 'human', userId },
      authoredAt: binding.authoredAt,
      state: 'active',
      scope: {
        subjects: [principal],
        actions: ['administration.configuration.apply'],
        resources: [{ kind: 'container', container }],
      },
      lifetime: { anchor: container, notAfter: '2026-10-20T00:00:00.000Z' },
      effect: 'allow',
      grant: {
        kind: 'worker-git-read-maintenance',
        networkGrantId: 'repository-read',
        host: 'git.example.test',
        port: 443,
        protocol: 'rest',
        repositoryPaths: ['/team/project.git'],
        binaries: ['/usr/bin/git'],
        validFrom: '2026-10-19T00:00:00.000Z',
      },
    };
    expect(
      PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements: [statement] }).statements
    ).toEqual([statement]);
    for (const lifetime of [
      { anchor: container },
      { anchor: container, notAfter: statement.grant.validFrom },
    ])
      expect(
        PolicyDocumentV1Schema.safeParse({
          schemaVersion: 1,
          statements: [{ ...statement, lifetime }],
        }).success
      ).toBe(false);
    for (const extra of [
      { agentId: container.id },
      { responsibleUserId: userId },
      { expiresAt: statement.lifetime.notAfter },
      { enabled: true },
    ])
      expect(PolicyGrantV1Schema.safeParse({ ...statement.grant, ...extra }).success).toBe(false);
  });

  it('separates scope from lifetime and defaults participant failure to human escalation', () => {
    const document = PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements: [binding] });
    expect(document.statements[0]).toMatchObject({
      failure: 'escalate-to-human',
      lifetime: { uses: 1 },
    });
    expect(
      PolicyLifetimeV1Schema.safeParse({
        anchor: { ...anchor, kind: 'future-container', id: 'owner-selector' },
      }).success
    ).toBe(true);
    expect(PolicyLifetimeV1Schema.safeParse({ anchor, uses: 0 }).success).toBe(false);
    expect(
      PolicyLifetimeV1Schema.safeParse({ anchor: { ...anchor, id: workspaceId } }).success
    ).toBe(false);
  });

  it('refuses wrong points, neutral decisive failure, wrong contracts and duplicate selectors', () => {
    for (const change of [
      { point: 'mcp.call-tool@completed' },
      { failure: 'continue' },
      { outputContract: 'advice-v1' },
      { mode: 'react' },
      { inputDisclosure: { ...scope, subjects: [] } },
    ])
      expect(PolicyBindingV1Schema.safeParse({ ...binding, ...change }).success).toBe(false);
    expect(
      PolicyDocumentV1Schema.safeParse({ schemaVersion: 1, statements: [binding, binding] }).success
    ).toBe(false);
    expect(PolicyDocumentV1Schema.safeParse({ schemaVersion: 2, statements: [] }).success).toBe(
      false
    );
  });

  it('labels reference-only operation proposals without changing the original I16 mode contracts', () => {
    const exported = protocol as unknown as Record<string, unknown>;
    expect(exported.POLICY_OPERATION_REFERENCE_INPUT_V1).toBe('operation-reference-summary-v1');
    expect(exported.POLICY_MODE_CONTRACTS_V1).toEqual({
      observe: { input: 'mcp-tool-summary-v1', output: 'observation-v1' },
      advise: { input: 'mcp-tool-summary-v1', output: 'advice-v1' },
      gate: { input: 'mcp-tool-summary-v1', output: 'gate-v1' },
    });
  });

  it('fixes the v1 contracts by mode without retained independent selectors', () => {
    expect(POLICY_MODE_CONTRACTS_V1).toEqual({
      observe: { input: 'mcp-tool-summary-v1', output: 'observation-v1' },
      advise: { input: 'mcp-tool-summary-v1', output: 'advice-v1' },
      gate: { input: 'mcp-tool-summary-v1', output: 'gate-v1' },
    });
    const parsed = PolicyBindingV1Schema.parse(binding);
    expect(parsed).not.toHaveProperty('point');
    expect(parsed).not.toHaveProperty('inputContract');
    expect(parsed).not.toHaveProperty('outputContract');
  });

  it('keeps Tool permission targets in exact MCP resources without a second grant selector', () => {
    const permission = {
      kind: 'permission',
      id: 'read-issues',
      author: principal,
      authority: { kind: 'human', userId },
      authoredAt: binding.authoredAt,
      scope,
      lifetime: { anchor, uses: 1 },
      state: 'inactive',
      grant: { kind: 'ordinary' },
    };
    for (const effect of ['allow', 'prohibit', 'require_approval']) {
      const statement = { ...permission, effect };
      expect(
        PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements: [statement] }).statements
      ).toEqual([statement]);
    }
    expect(PolicyGrantV1Schema.safeParse({ kind: 'ordinary', toolNames: ['read'] }).success).toBe(
      false
    );
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        statements: [
          {
            ...permission,
            effect: 'require_approval',
            grant: { kind: 'gateway-tool-rule', toolNames: ['read', 'write'] },
          },
        ],
      }).success
    ).toBe(false);
  });

  it('retains real Kernel evidence separately and forbids gate use consumption', () => {
    const decision = {
      operation: binding.operation,
      stage: binding.stage,

      proposalDigest: digest,
      authorizationRevision: digest,
      subject: {
        principal,
        onBehalfOf: null,
        actor: { kind: 'agent', id: 'worker', responsibleUserId: userId },
        process: { workspaceId, threadId, turnId },
        credentialKind: 'worker-package',
        responsibleHumanId: userId,
      },
      role: 'final',
      kernel: { effect: 'deny', reason: 'prohibited' },
      invocations: [],
      consumedStatements: [],
    };
    expect(PolicyDecisionV1Schema.parse(decision).kernel?.effect).toBe('deny');
    expect(PolicyDecisionV1Schema.safeParse({ ...decision, kernel: null }).success).toBe(true);
    expect(
      PolicyDecisionV1Schema.safeParse({
        ...decision,
        consumedStatements: [{ id: binding.id, digest }],
      }).success
    ).toBe(false);
    expect(PolicyDecisionV1Schema.safeParse({ ...decision, kernel: undefined }).success).toBe(
      false
    );
    expect(
      PolicyDecisionV1Schema.safeParse({
        ...decision,
        role: 'gate',
        binding: { id: binding.id, digest },
        consumedStatements: [{ id: binding.id, digest }],
      }).success
    ).toBe(false);
  });

  it('binds a Goal delegation to the intent command and an explicit whole Goal or card root', () => {
    const statement = {
      id: 'goal-domain',
      kind: 'delegation',
      state: 'inactive',
      author: principal,
      authority: { kind: 'human', userId },
      authoredAt: binding.authoredAt,
      scope,
      lifetime: { anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'goal', id: 'goal' } },
      delegate: { kind: 'agent', id: 'goal-coordinator' },
      purpose: 'goal-domain',
      source: {
        workspaceId,
        goalId: 'goal',
        intentRevision: 0,
        commandRequestId: '0193a8b0-0000-7000-8000-000000000001',
        rootCardId: null,
      },
    };
    expect(
      PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements: [statement] }).statements
    ).toEqual([statement]);
    const valid = (source: unknown) =>
      PolicyDelegationV1Schema.safeParse({ ...statement, source }).success;
    expect(
      valid({
        ...statement.source,
        rootCardId: 'editorial',
        intentRevision: Number.MAX_SAFE_INTEGER,
      })
    ).toBe(true);
    for (const key of Object.keys(statement.source)) {
      expect(
        valid(
          Object.fromEntries(Object.entries(statement.source).filter(([name]) => name !== key))
        ),
        key
      ).toBe(false);
    }
    for (const invalid of [
      { planVersionId: 'plan' },
      { planDigest: digest },
      { approvalRequestId: 'request' },
      { workspaceId: 'invalid' },
      { goalId: '' },
      { goalId: 'g'.repeat(161) },
      { intentRevision: -1 },
      { intentRevision: 1.5 },
      { intentRevision: Number.MAX_SAFE_INTEGER + 1 },
      { commandRequestId: 'request' },
      { rootCardId: '' },
      { rootCardId: 'r'.repeat(161) },
    ])
      expect(valid({ ...statement.source, ...invalid }), JSON.stringify(invalid)).toBe(false);
    expect(PolicyDelegationV1Schema.safeParse({ ...statement, source: undefined }).success).toBe(
      false
    );
    expect(
      PolicyDelegationV1Schema.safeParse({ ...statement, purpose: 'participant-envelope' }).success
    ).toBe(false);
  });

  it('validates canonical maintenance host syntax including bracketed IPv6', () => {
    const baseGrant = {
      kind: 'worker-git-read-maintenance' as const,
      networkGrantId: 'repository-read',
      host: 'git.example.test',
      port: 443,
      protocol: 'rest' as const,
      repositoryPaths: ['/team/project.git'],
      binaries: ['/usr/bin/git'],
      validFrom: '2026-10-19T00:00:00.000Z',
    };
    const parsedGrant = PolicyGrantV1Schema.parse({ ...baseGrant, host: '[::1]' });
    expect(parsedGrant.kind).toBe('worker-git-read-maintenance');
    if (parsedGrant.kind !== 'worker-git-read-maintenance') {
      throw new Error(`Expected worker-git-read-maintenance grant, got ${parsedGrant.kind}`);
    }
    expect(parsedGrant.host).toBe('[::1]');
    for (const badHost of [
      '',
      'GIT.example.test',
      '-bad.example.test',
      'bad-.example.test',
      'git.example.test:8443',
      'git.example.test/repo',
      'user@git.example.test',
      'git.example.test?x=1',
      'git.example.test#frag',
    ]) {
      expect(PolicyGrantV1Schema.safeParse({ ...baseGrant, host: badHost }).success).toBe(false);
    }
  });

  it('enforces canonical unique repositoryPaths and binaries on maintenance grants', () => {
    const baseGrant = {
      kind: 'worker-git-read-maintenance' as const,
      networkGrantId: 'repository-read',
      host: 'git.example.test',
      port: 443,
      protocol: 'rest' as const,
      repositoryPaths: ['/team/project.git'],
      binaries: ['/usr/bin/git'],
      validFrom: '2026-10-19T00:00:00.000Z',
    };
    for (const repositoryPaths of [
      [],
      ['team/project.git'],
      ['/team/project.git/'],
      ['/team/../project.git'],
      ['/team/./project.git'],
      ['/team/project.git', '/team/project.git'],
    ]) {
      expect(PolicyGrantV1Schema.safeParse({ ...baseGrant, repositoryPaths }).success).toBe(false);
    }
    for (const binaries of [
      [],
      ['usr/bin/git'],
      ['/usr/bin/git/'],
      ['/usr//bin/git'],
      ['/usr/./bin/git'],
      ['/usr/../bin/git'],
      ['/usr/bin/git\x7f'],
      ['/usr/bin/git\x1f'],
      ['/usr/bin/git', '/usr/bin/git'],
    ]) {
      expect(PolicyGrantV1Schema.safeParse({ ...baseGrant, binaries }).success).toBe(false);
    }
  });

  it('refuses duplicate maintenance subject-resource-grant tuples in a PolicyDocumentV1', () => {
    const container = { owner: { kind: 'server' as const }, kind: 'agent', id: 'worker-git' };
    const statement1 = {
      kind: 'permission' as const,
      id: 'git-read-1',
      author: principal,
      authority: { kind: 'human' as const, userId },
      authoredAt: binding.authoredAt,
      state: 'active' as const,
      scope: {
        subjects: [principal],
        actions: ['administration.configuration.apply'],
        resources: [{ kind: 'container' as const, container }],
      },
      lifetime: { anchor: container, notAfter: '2026-10-20T00:00:00.000Z' },
      effect: 'allow' as const,
      grant: {
        kind: 'worker-git-read-maintenance' as const,
        networkGrantId: 'repository-read',
        host: 'git.example.test',
        port: 443,
        protocol: 'rest' as const,
        repositoryPaths: ['/team/project.git'],
        binaries: ['/usr/bin/git'],
        validFrom: '2026-10-19T00:00:00.000Z',
      },
    };
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        statements: [statement1, { ...statement1, id: 'git-read-2' }],
      }).success
    ).toBe(false);
  });

  it('requires gate decisions to carry a binding and omit kernel results', () => {
    const gateDecision = {
      operation: binding.operation,
      stage: binding.stage,
      proposalDigest: digest,
      authorizationRevision: digest,
      subject: {
        principal,
        onBehalfOf: null,
        actor: { kind: 'agent' as const, id: 'worker', responsibleUserId: userId },
        process: { workspaceId, threadId, turnId },
        credentialKind: 'worker-package' as const,
        responsibleHumanId: userId,
      },
      role: 'gate' as const,
      binding: { id: binding.id, digest },
      invocations: [{ kind: 'decision' as const, id: 'pd_00000000-0000-7000-8000-000000000001' }],
      consumedStatements: [],
    };
    expect(PolicyDecisionV1Schema.parse(gateDecision)).toEqual(gateDecision);
    expect(PolicyDecisionV1Schema.safeParse({ ...gateDecision, binding: undefined }).success).toBe(
      false
    );
    expect(PolicyDecisionV1Schema.safeParse({ ...gateDecision, kernel: null }).success).toBe(false);
    expect(
      PolicyDecisionV1Schema.safeParse({
        ...gateDecision,
        kernel: { effect: 'allow', reason: 'ok' },
      }).success
    ).toBe(false);
  });

  it('admits PolicyAgentPrincipalV1 statements in a PolicyDocumentV1', () => {
    const agentPrincipal = {
      id: 'agent-principal-1',
      kind: 'agent-principal' as const,
      state: 'active' as const,
      author: principal,
      authority: { kind: 'human' as const, userId },
      authoredAt: binding.authoredAt,
      scope,
      lifetime: { anchor, uses: 1 },
      agentId: 'agent_1',
      creator: principal,
      responsibleHumanId: userId,
      responsibility: principal,
    };
    expect(PolicyAgentPrincipalV1Schema.parse(agentPrincipal)).toEqual(agentPrincipal);
    expect(
      PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements: [agentPrincipal] }).statements
    ).toEqual([agentPrincipal]);
  });

  it('enforces strict fields and text length bounds on PolicyAgentGateOutputV1', () => {
    const gateOutput = {
      decision: 'escalate' as const,
      risk: 'medium',
      authorizationAssessment: 'requires review',
      rationale: 'touching shared production config',
    };
    expect(PolicyAgentGateOutputV1Schema.parse(gateOutput)).toEqual(gateOutput);
    expect(
      PolicyAgentGateOutputV1Schema.safeParse({ ...gateOutput, rationale: 'x'.repeat(2001) })
        .success
    ).toBe(false);
    expect(PolicyAgentGateOutputV1Schema.safeParse({ ...gateOutput, extra: true }).success).toBe(
      false
    );
  });

  it('enforces strict digest-only evidence on PolicyInvocationV1', () => {
    const invocation = {
      binding: { id: binding.id, digest },
      operation: binding.operation,
      stage: binding.stage,
      mode: binding.mode,
      policyRevision: digest,
      authorizationRevision: digest,
      proposalDigest: digest,
      subject: {
        principal,
        onBehalfOf: null,
        actor: { kind: 'user' as const, id: userId },
        process: null,
        credentialKind: 'session' as const,
        responsibleHumanId: userId,
      },
      participant: { id: 'test-review', version: digest },
      inputDigest: digest,
      outputDigest: null,
      outcome: 'timeout' as const,
      startedAt: '2026-10-18T00:00:00Z',
      completedAt: '2026-10-18T00:00:01Z',
      capabilityCallId: null,
    };
    expect(PolicyInvocationV1Schema.parse(invocation)).toEqual(invocation);
    expect(PolicyInvocationV1Schema.safeParse({ ...invocation, rawInput: '{}' }).success).toBe(
      false
    );
  });

  it('validates PolicyWriteProposalV1 and PolicyWriteOutcomeV1 version and candidate bounds', () => {
    const proposal = {
      schemaVersion: 1 as const,
      proposer: principal,
      rationale: 'Add issue review binding',
      baseRevision: digest,
      proposed: { schemaVersion: 1 as const, statements: [binding] },
      validation: 'valid' as const,
    };
    expect(PolicyWriteProposalV1Schema.parse(proposal).proposed.statements).toHaveLength(1);
    expect(PolicyWriteProposalV1Schema.safeParse({ ...proposal, schemaVersion: 2 }).success).toBe(
      false
    );

    const outcome = {
      candidate: {
        artifactId: 'ar_00000000-0000-7000-8000-000000000001',
        version: 1,
        digest,
      },
      decider: principal,
      decidedAt: '2026-10-18T00:00:02Z',
      approval: {
        proposalDigest: digest,
        policyRevision: digest,
        authorizationRevision: digest,
      },
      validation: 'valid' as const,
      persistedRevision: digest,
      activeRevision: digest,
      outcome: 'active' as const,
    };
    expect(PolicyWriteOutcomeV1Schema.parse(outcome)).toEqual(outcome);
    expect(
      PolicyWriteOutcomeV1Schema.safeParse({
        ...outcome,
        candidate: { ...outcome.candidate, version: 0 },
      }).success
    ).toBe(false);
  });

  it('validates Policy groups, document-wide 4,096 membership bound, restrictions-only usage, and fails closed on older readers', () => {
    const userIdAt = (index: number) =>
      `usr_00000000-0000-7000-8000-${index.toString(16).padStart(12, '0')}`;
    const workspaceAnchor = {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'workspace',
      id: workspaceId,
    };
    const groupProhibit = {
      id: 'group-prohibit-tool',
      kind: 'permission' as const,
      state: 'active' as const,
      effect: 'prohibit' as const,
      grant: { kind: 'ordinary' as const },
      author: principal,
      authority: { kind: 'human' as const, userId },
      authoredAt: '2026-12-26T00:00:00Z',
      lifetime: { anchor: workspaceAnchor },
      scope: {
        subjects: [{ kind: 'group' as const, id: 'contractors' }],
        actions: ['tool.use'],
        resources: scope.resources,
      },
    };
    // Accepts empty group, populated group, prohibit, and require_approval.
    expect(
      PolicyDocumentV1Schema.parse({
        schemaVersion: 1,
        groups: [{ id: 'contractors', members: [] }],
        statements: [groupProhibit],
      }).groups
    ).toEqual([{ id: 'contractors', members: [] }]);
    expect(
      PolicyDocumentV1Schema.parse({
        schemaVersion: 1,
        groups: [{ id: 'contractors', members: [userId] }],
        statements: [{ ...groupProhibit, effect: 'require_approval' }],
      }).statements
    ).toHaveLength(1);

    // Rejects duplicate group IDs, duplicate members, dangling refs, and deleting a referenced group.
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [
          { id: 'contractors', members: [userId] },
          { id: 'contractors', members: [] },
        ],
        statements: [groupProhibit],
      }).success
    ).toBe(false);
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [{ id: 'contractors', members: [userId, userId] }],
        statements: [groupProhibit],
      }).success
    ).toBe(false);
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [],
        statements: [groupProhibit],
      }).success
    ).toBe(false);
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [],
        statements: [{ ...groupProhibit, state: 'inactive' }],
      }).success
    ).toBe(false);

    // Rejects group selectors in allow permissions, gate bindings, observe bindings, delegations, and Workspace allows.
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [{ id: 'contractors', members: [userId] }],
        statements: [{ ...groupProhibit, effect: 'allow' }],
      }).success
    ).toBe(false);
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [{ id: 'contractors', members: [userId] }],
        statements: [
          {
            ...binding,
            scope: { ...binding.scope, subjects: [{ kind: 'group', id: 'contractors' }] },
          },
        ],
      }).success
    ).toBe(false);
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [{ id: 'contractors', members: [userId] }],
        statements: [
          {
            ...binding,
            mode: 'observe',
            stage: 'completed',
            inputDisclosure: {
              ...binding.inputDisclosure,
              subjects: [{ kind: 'group', id: 'contractors' }],
            },
          },
        ],
      }).success
    ).toBe(false);
    expect(
      WorkspaceResourcePolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [{ id: 'contractors', members: [userId] }],
        statements: [{ ...groupProhibit, effect: 'allow' }],
      }).success
    ).toBe(false);

    // Bounds: max 256 groups, max 1,024 per group, max 4,096 total memberships across a document.
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: Array.from({ length: POLICY_MAX_GROUPS + 1 }, (_, index) => ({
          id: `g-${index}`,
          members: [],
        })),
        statements: [],
      }).success
    ).toBe(false);
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [
          {
            id: 'too-big',
            members: Array.from({ length: POLICY_GROUP_MAX_MEMBERS + 1 }, (_, i) =>
              userIdAt(i + 1)
            ),
          },
        ],
        statements: [],
      }).success
    ).toBe(false);
    const fullGroups = Array.from({ length: 4 }, (_, groupIdx) => ({
      id: `tier-${groupIdx}`,
      members: Array.from({ length: POLICY_GROUP_MAX_MEMBERS }, (_, memberIdx) =>
        userIdAt(groupIdx * POLICY_GROUP_MAX_MEMBERS + memberIdx + 1)
      ),
    }));
    expect(fullGroups.reduce((sum, group) => sum + group.members.length, 0)).toBe(
      POLICY_DOCUMENT_MAX_GROUP_MEMBERSHIPS
    );
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: fullGroups,
        statements: [],
      }).success
    ).toBe(true);
    expect(
      PolicyDocumentV1Schema.safeParse({
        schemaVersion: 1,
        groups: [...fullGroups, { id: 'one-more', members: [userIdAt(99999)] }],
        statements: [],
      }).success
    ).toBe(false);

    // Pre-groups strict reader fails closed on unknown `groups` field and unknown `{ kind: 'group' }` subject.
    const olderSubjectSchema = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('human'), id: z.string() }).strict(),
      z.object({ kind: z.literal('agent'), id: z.string() }).strict(),
      z
        .object({
          kind: z.literal('process'),
          workspaceId: z.string(),
          threadId: z.string(),
          turnId: z.string(),
        })
        .strict(),
    ]);
    const olderDocSchema = z
      .object({
        schemaVersion: z.literal(1),
        statements: z.array(
          z.object({ scope: z.object({ subjects: z.array(olderSubjectSchema) }) })
        ),
      })
      .strict();
    expect(
      olderDocSchema.safeParse({
        schemaVersion: 1,
        groups: [{ id: 'contractors', members: [userId] }],
        statements: [],
      }).success
    ).toBe(false);
    expect(olderSubjectSchema.safeParse({ kind: 'group', id: 'contractors' }).success).toBe(false);

    // Q3: WorkspaceResourcePolicyDocumentV1Schema runs group refinement once (1 issue, not 2).
    const wsDupGroup = WorkspaceResourcePolicyDocumentV1Schema.safeParse({
      schemaVersion: 1,
      groups: [
        { id: 'contractors', members: [userId] },
        { id: 'contractors', members: [] },
      ],
      statements: [groupProhibit],
    });
    expect(wsDupGroup.success).toBe(false);
    if (!wsDupGroup.success) {
      expect(wsDupGroup.error.issues).toHaveLength(1);
    }
    const wsMissingGroup = WorkspaceResourcePolicyDocumentV1Schema.safeParse({
      schemaVersion: 1,
      groups: [],
      statements: [groupProhibit],
    });
    expect(wsMissingGroup.success).toBe(false);
    if (!wsMissingGroup.success) {
      expect(wsMissingGroup.error.issues).toHaveLength(1);
    }

    // R2: Standalone scopes (delegations, bindings, agent principals) reject group selectors directly.
    const groupScope = { ...scope, subjects: [{ kind: 'group', id: 'contractors' }] };
    expect(PolicyScopeV1Schema.safeParse(groupScope).success).toBe(false);
    const groupDelegation = {
      id: 'goal-domain-with-group',
      kind: 'delegation',
      state: 'active',
      author: principal,
      authority: { kind: 'human', userId },
      authoredAt: binding.authoredAt,
      scope: groupScope,
      lifetime: { anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'goal', id: 'g1' } },
      delegate: { kind: 'agent', id: 'goal-coordinator' },
      purpose: 'goal-domain',
      source: {
        workspaceId,
        goalId: 'g1',
        intentRevision: 1,
        commandRequestId: '0193a8b0-0000-7000-8000-000000000001',
        rootCardId: 'card',
      },
    };
    expect(
      PolicyDelegationV1Schema.safeParse({
        ...groupDelegation,
        scope: { ...scope, subjects: [groupDelegation.delegate] },
      }).success
    ).toBe(true);
    expect(PolicyDelegationV1Schema.safeParse(groupDelegation).success).toBe(false);
    expect(PolicyBindingV1Schema.safeParse({ ...binding, scope: groupScope }).success).toBe(false);
    expect(
      PolicyBindingV1Schema.safeParse({ ...binding, inputDisclosure: groupScope }).success
    ).toBe(false);
    expect(
      PolicyAgentPrincipalV1Schema.safeParse({
        id: 'agent-principal-group',
        kind: 'agent-principal',
        state: 'active',
        author: principal,
        authority: { kind: 'human', userId },
        authoredAt: binding.authoredAt,
        scope: groupScope,
        lifetime: binding.lifetime,
        agent: { kind: 'agent', id: 'reviewer' },
        profile: { kind: 'role', id: 'security' },
      }).success
    ).toBe(false);

    // O(1) group lookup caches frozen groups and never serves stale results on mutable mutation.
    const user2 = userIdAt(2);
    const frozenGroups = Object.freeze([
      Object.freeze({
        id: 'contractors',
        members: Object.freeze([userId]) as unknown as string[],
      }),
    ]);
    const set1 = policyGroupMemberSet(frozenGroups, 'contractors');
    const set2 = policyGroupMemberSet(frozenGroups, 'contractors');
    expect(set1).toBe(set2);
    expect(set1.has(userId)).toBe(true);
    expect(set1.has(user2)).toBe(false);

    const mutableMembers = [userId];
    const mutableGroups = [{ id: 'contractors', members: mutableMembers }];
    expect(policyGroupMemberSet(mutableGroups, 'contractors').has(user2)).toBe(false);
    mutableMembers.push(user2);
    expect(policyGroupMemberSet(mutableGroups, 'contractors').has(user2)).toBe(true);
  });
});
