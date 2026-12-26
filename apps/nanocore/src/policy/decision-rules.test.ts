import {
  buildPolicyEvaluatedRules,
  POLICY_EVALUATED_RULES_MAX_ENTRIES,
  type PolicyDocumentV1,
  type PolicyEvaluatedRulesV1,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import { comparePermissionDecisionRules } from './decision-rules.js';
import type { StoredPermissionDecisionRecord } from './policy-storage.js';
import { evaluatedRulesOfKernelDecision, evaluatePolicyKernel } from './workspace-access.js';

const USER_A = 'usr_00000000-0000-7000-8000-000000000001';
const USER_B = 'usr_00000000-0000-7000-8000-000000000002';
const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';

function makeProhibition(
  id: string,
  action: string,
  owner: 'server' | 'workspace'
): PolicyDocumentV1['statements'][number] {
  return {
    id,
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    author: { kind: 'human', id: USER_A },
    authority: { kind: 'human', userId: USER_A },
    authoredAt: '2026-12-26T00:00:00.000Z',
    grant: { kind: 'ordinary' },
    lifetime: {
      anchor:
        owner === 'server'
          ? { owner: { kind: 'server' }, kind: 'server', id: 'server' }
          : {
              owner: { kind: 'workspace', workspaceId: WORKSPACE_ID },
              kind: 'workspace',
              id: WORKSPACE_ID,
            },
    },
    scope: {
      subjects: [{ kind: 'human', id: USER_B }],
      actions: [action],
      resources: [
        {
          kind: 'container',
          container: {
            owner: { kind: 'workspace', workspaceId: WORKSPACE_ID },
            kind: 'workspace',
            id: WORKSPACE_ID,
          },
        },
      ],
    },
  };
}

function makeDecision(
  overrides: Partial<StoredPermissionDecisionRecord> = {}
): StoredPermissionDecisionRecord {
  const digest = `sha256:${'a'.repeat(64)}`;
  return {
    decisionId: 'pd_00000000-0000-7000-8000-000000000001',
    ownerScope: 'workspace',
    workspaceId: WORKSPACE_ID,
    policyEngineVersion: 'nanocore-policy:v1',
    policySnapshotId: digest,
    subjectSummary: { principal: { kind: 'human', id: USER_B }, responsibleHumanId: USER_B },
    action: 'vault.use',
    resourceSummary: { workspaceId: WORKSPACE_ID },
    contextSummary: {},
    result: 'deny',
    reasonCode: 'prohibited',
    enforcementPoint: 'vault.binding-deliver@decide',
    requiredApprovalKind: null,
    approvalId: null,
    auditEventId: 'aud_00000000-0000-7000-8000-000000000001',
    createdAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

describe('comparePermissionDecisionRules', () => {
  it('compares equal statementIds in Server Policy and Workspace Policy independently without mutating the decision', () => {
    const serverStmt = makeProhibition('shared-rule', 'vault.use', 'server');
    const workspaceStmt = makeProhibition('shared-rule', 'vault.admin', 'workspace');
    const serverDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [serverStmt] };
    const workspaceDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [workspaceStmt] };

    const evaluatedRules: PolicyEvaluatedRulesV1 = buildPolicyEvaluatedRules([
      {
        document: 'server',
        statementId: 'shared-rule',
        digest: effectivePolicyStatementDigest(serverStmt, serverDoc),
        role: 'decided',
      },
      {
        document: 'workspace',
        statementId: 'shared-rule',
        digest: effectivePolicyStatementDigest(workspaceStmt, workspaceDoc),
        role: 'matched',
      },
    ]);
    const decision = makeDecision({ evaluatedRules });
    const snapshotBefore = JSON.stringify(decision);

    // Both unchanged.
    expect(
      comparePermissionDecisionRules(decision, { server: serverDoc, workspace: workspaceDoc })
    ).toEqual({
      rules: [
        { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'same' },
        { document: 'workspace', statementId: 'shared-rule', role: 'matched', state: 'same' },
      ],
      rulesTruncated: false,
    });

    // Edit only Workspace Policy -> only workspace entry changes.
    const editedWorkspaceDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [makeProhibition('shared-rule', 'workspace.write', 'workspace')],
    };
    expect(
      comparePermissionDecisionRules(decision, { server: serverDoc, workspace: editedWorkspaceDoc })
    ).toEqual({
      rules: [
        { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'same' },
        { document: 'workspace', statementId: 'shared-rule', role: 'matched', state: 'changed' },
      ],
      rulesTruncated: false,
    });

    // Remove only Server Policy rule -> only server entry is gone.
    expect(
      comparePermissionDecisionRules(decision, {
        server: { schemaVersion: 1, statements: [] },
        workspace: workspaceDoc,
      })
    ).toEqual({
      rules: [
        { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'gone' },
        { document: 'workspace', statementId: 'shared-rule', role: 'matched', state: 'same' },
      ],
      rulesTruncated: false,
    });

    // Make only Workspace Policy unreadable -> only workspace entry becomes unknown.
    expect(
      comparePermissionDecisionRules(decision, { server: serverDoc, workspace: null })
    ).toEqual({
      rules: [
        { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'same' },
        { document: 'workspace', statementId: 'shared-rule', role: 'matched', state: 'unknown' },
      ],
      rulesTruncated: false,
    });

    // Decision record is immutable (A-POL-21, A-POL-22).
    expect(JSON.stringify(decision)).toBe(snapshotBefore);
  });

  it('distinguishes unrecorded rules from recorded empty lists and truncated 64-entry lists', () => {
    const serverDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };

    // Decision without kernelTrace -> rules: null, rulesTruncated omitted.
    const unknown = comparePermissionDecisionRules(makeDecision(), {
      server: serverDoc,
      workspace: serverDoc,
    });
    expect(unknown).toEqual({ rules: null });
    expect('rulesTruncated' in unknown).toBe(false);

    const trace = comparePermissionDecisionRules(
      makeDecision({
        contextSummary: {
          kernelTrace: {
            matchedAssociations: [],
            matchedProhibitions: ['old-rule'],
          },
        },
      }),
      { server: serverDoc, workspace: serverDoc }
    );
    expect(trace).toEqual({ rules: null });
    expect('rulesTruncated' in trace).toBe(false);

    // Recorded empty list -> rules: [], rulesTruncated: false.
    expect(
      comparePermissionDecisionRules(
        makeDecision({ evaluatedRules: { schemaVersion: 1, entries: [], truncated: false } }),
        { server: serverDoc, workspace: serverDoc }
      )
    ).toEqual({ rules: [], rulesTruncated: false });

    // Truncated list of 64 entries -> rulesTruncated: true.
    const statements = Array.from({ length: POLICY_EVALUATED_RULES_MAX_ENTRIES + 2 }, (_, index) =>
      makeProhibition(`rule-${String(index).padStart(2, '0')}`, 'vault.use', 'server')
    );
    const fullServerDoc: PolicyDocumentV1 = { schemaVersion: 1, statements };
    const truncatedRules = buildPolicyEvaluatedRules(
      statements.map((statement) => ({
        document: 'server' as const,
        statementId: statement.id,
        digest: effectivePolicyStatementDigest(statement, fullServerDoc),
        role: 'decided' as const,
      }))
    );
    const compared = comparePermissionDecisionRules(
      makeDecision({ evaluatedRules: truncatedRules }),
      { server: fullServerDoc, workspace: serverDoc }
    );
    expect(compared.rulesTruncated).toBe(true);
    expect(compared.rules).toHaveLength(POLICY_EVALUATED_RULES_MAX_ENTRIES);
    expect(compared.rules?.every((rule) => rule.state === 'same' && rule.role === 'decided')).toBe(
      true
    );
  });

  it('merges consumed statements distinctly from decided and matched rules', () => {
    const stmtA = makeProhibition('rule-decided', 'vault.use', 'server');
    const stmtB = makeProhibition('rule-consumed', 'vault.use', 'server');
    const stmtC = makeProhibition('rule-matched', 'vault.use', 'server');
    const serverDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [stmtA, stmtB, stmtC] };
    const digestA = policyDigest(stmtA);
    const digestB = policyDigest(stmtB);
    const digestC = policyDigest(stmtC);
    const decision = makeDecision({
      result: 'allow',
      reasonCode: 'granted',
      evaluatedRules: buildPolicyEvaluatedRules([
        { document: 'server', statementId: 'rule-decided', digest: digestA, role: 'decided' },
        { document: 'server', statementId: 'rule-consumed', digest: digestB, role: 'matched' },
        { document: 'server', statementId: 'rule-matched', digest: digestC, role: 'matched' },
      ]),
      mediation: {
        operation: 'vault.binding-deliver',
        stage: 'decide',
        proposalDigest: digestA,
        authorizationRevision: digestA,
        subject: {
          principal: { kind: 'human', id: USER_B },
          onBehalfOf: null,
          actor: { kind: 'user', id: USER_B },
          process: null,
          credentialKind: 'session',
          responsibleHumanId: USER_B,
        },
        role: 'final',
        kernel: { effect: 'allow', reason: 'granted' },
        invocations: [],
        consumedStatements: [{ id: 'rule-consumed', digest: digestB }],
      },
    });

    expect(
      comparePermissionDecisionRules(decision, { server: serverDoc, workspace: null })
    ).toEqual({
      rules: [
        { document: 'server', statementId: 'rule-decided', role: 'decided', state: 'same' },
        { document: 'server', statementId: 'rule-consumed', role: 'consumed', state: 'same' },
        { document: 'server', statementId: 'rule-matched', role: 'matched', state: 'same' },
      ],
      rulesTruncated: false,
    });
  });

  it('detects member-only group changes through effectivePolicyStatementDigest', () => {
    const statement = {
      id: 'group-rule',
      scope: { subjects: [{ kind: 'group', id: 'contractors' }] },
    };
    const docBefore = {
      groups: [{ id: 'contractors', members: [USER_A] }],
    };
    const docAfter = {
      groups: [{ id: 'contractors', members: [USER_A, USER_B] }],
    };
    const digestBefore = effectivePolicyStatementDigest(statement, docBefore);
    const digestAfter = effectivePolicyStatementDigest(statement, docAfter);
    expect(digestBefore).not.toBe(digestAfter);
    // Order of members does not affect digest.
    expect(
      effectivePolicyStatementDigest(statement, {
        groups: [{ id: 'contractors', members: [USER_B, USER_A] }],
      })
    ).toBe(digestAfter);
  });

  it('does not infer a rule list from gate or audit invocations', () => {
    const final = (invocations: object[]) =>
      comparePermissionDecisionRules(
        {
          result: 'allow',
          contextSummary: {
            kernelTrace: {
              matchedAssociations: ['assoc:workspace-active-member'],
              matchedProhibitions: [],
            },
          },
          mediation: { invocations, consumedStatements: [] },
        } as unknown as StoredPermissionDecisionRecord,
        { server: null, workspace: null }
      );
    for (const invocation of [
      { kind: 'decision', id: 'pd_gate' },
      { kind: 'audit', id: 'aud_observation' },
    ]) {
      expect(final([invocation])).toEqual({ rules: null });
    }
  });

  it('does not infer a rule list from consumed statements and a trace', () => {
    const recorded = { id: 'recorded', digest: policyDigest({ id: 'recorded' }) };
    const decision = {
      result: 'allow',
      contextSummary: {
        kernelTrace: { matchedAssociations: ['named:0'], matchedProhibitions: [] },
      },
      mediation: { invocations: [], consumedStatements: [recorded] },
    } as unknown as StoredPermissionDecisionRecord;
    const present = { statements: [{ id: 'recorded' }] } as unknown as PolicyDocumentV1;
    for (const server of [null, present]) {
      expect(comparePermissionDecisionRules(decision, { server, workspace: null })).toEqual({
        rules: null,
      });
    }
  });

  it('returns not_comparable for a consumed statement whose document is unknown instead of comparing against Server Policy', () => {
    const serverStmt = makeProhibition('unmatched-consumed', 'vault.use', 'server');
    const serverDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [serverStmt] };
    const digest = effectivePolicyStatementDigest(serverStmt, serverDoc);
    const decision = makeDecision({
      result: 'allow',
      reasonCode: 'granted',
      evaluatedRules: buildPolicyEvaluatedRules([]),
      mediation: {
        operation: 'vault.binding-deliver',
        stage: 'decide',
        proposalDigest: digest,
        authorizationRevision: digest,
        subject: {
          principal: { kind: 'human', id: USER_B },
          onBehalfOf: null,
          actor: { kind: 'user', id: USER_B },
          process: null,
          credentialKind: 'session',
          responsibleHumanId: USER_B,
        },
        role: 'final',
        kernel: { effect: 'allow', reason: 'granted' },
        invocations: [],
        consumedStatements: [{ id: 'unmatched-consumed', digest }],
      },
    });
    expect(
      comparePermissionDecisionRules(decision, { server: serverDoc, workspace: null })
    ).toEqual({
      rules: [{ statementId: 'unmatched-consumed', role: 'consumed', state: 'not_comparable' }],
      rulesTruncated: false,
    });
  });

  it('does not misclassify authored prohibition deny:export as a Core built-in', () => {
    const compared = comparePermissionDecisionRules(
      makeDecision({
        contextSummary: {
          kernelTrace: {
            matchedAssociations: [],
            matchedProhibitions: ['deny:export'],
          },
        },
      }),
      { server: { schemaVersion: 1, statements: [] }, workspace: null }
    );
    expect(compared).toEqual({ rules: null });
    expect('rulesTruncated' in compared).toBe(false);
  });

  it('returns undefined for an unregistered PolicyDecision and [] for a real rule-free kernel decision', () => {
    const real = evaluatePolicyKernel({
      facts: {
        userId: USER_B,
        activeUser: true,
        administrator: false,
        credential: {
          kind: 'session',
          current: true,
          workspaceBound: true,
          readOnly: false,
        },
      },
      target: { kind: 'workspace', workspaceId: WORKSPACE_ID, active: true, membership: 'member' },
      operation: 'workspace.read',
      mutating: false,
    });
    const forged = { ...real };
    expect(evaluatedRulesOfKernelDecision(forged)).toBeUndefined();
    expect(evaluatedRulesOfKernelDecision(real)).toEqual([]);

    // Returned kernel diagnostics (e.g. missing-operation) never register as complete [].
    const diagnostic = evaluatePolicyKernel({
      facts: {
        userId: USER_B,
        activeUser: true,
        administrator: false,
        credential: {
          kind: 'session',
          current: true,
          workspaceBound: true,
          readOnly: false,
        },
      },
      target: { kind: 'workspace', workspaceId: WORKSPACE_ID, active: true, membership: 'member' },
      operation: 'unknown.operation',
      mutating: false,
    });
    expect(diagnostic.reasons).toEqual([
      { code: 'missing-operation', operation: 'unknown.operation' },
    ]);
    expect(evaluatedRulesOfKernelDecision(diagnostic)).toBeUndefined();
  });

  it('keeps rules unknown for both error and allow decisions with only a role trace', () => {
    const digest = `sha256:${'1'.repeat(64)}`;
    const erroredWithRoleTrace = makeDecision({
      result: 'error',
      reasonCode: 'evaluation_error',
      contextSummary: {
        kernelTrace: {
          matchedAssociations: ['assoc:workspace-active-member'],
          matchedProhibitions: [],
        },
      },
      mediation: {
        operation: 'mcp.call-tool',
        stage: 'decide',
        proposalDigest: digest,
        authorizationRevision: digest,
        subject: {
          principal: { kind: 'human', id: USER_B },
          onBehalfOf: null,
          actor: { kind: 'user', id: USER_B },
          process: null,
          credentialKind: 'session',
          responsibleHumanId: USER_B,
        },
        role: 'final',
        kernel: { effect: 'allow', reason: 'association-grant' },
        invocations: [],
        consumedStatements: [],
      },
    });
    const comparedError = comparePermissionDecisionRules(erroredWithRoleTrace, {
      server: { schemaVersion: 1, statements: [] },
      workspace: null,
    });
    expect(comparedError).toEqual({ rules: null });
    expect('rulesTruncated' in comparedError).toBe(false);

    const allowed = makeDecision({
      ...erroredWithRoleTrace,
      result: 'allow',
      reasonCode: 'granted',
    });
    expect(
      comparePermissionDecisionRules(allowed, {
        server: { schemaVersion: 1, statements: [] },
        workspace: null,
      })
    ).toEqual({ rules: null });
  });
});
