import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateAccess, type PolicyDecision, type PolicyState } from '@openkit/policy-kernel';
import {
  type PolicyBindingV1,
  PolicyDelegationV1Schema,
  type PolicyDocumentV1,
  PolicyPermissionV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import { comparePermissionDecisionRules } from '../policy/decision-rules.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  listWorkspacePermissionDecisionsOffMain,
  readPolicyStatementUseCountOffMain,
} from '../policy/permission-decisions.js';
import { type PolicyProposal, selectHumanToolConditions } from '../policy/statements.js';
import {
  evaluateGoalTaskAccess,
  evaluatePolicyKernel,
  type GoalTaskAccessInput,
} from '../policy/workspace-access.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { withHumanMcpApproval } from '../test-support/mcp-tool-policy.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';

const workspaceId = testEntityId('ws', 'goal-classification');
const humanId = testEntityId('usr', 'goal-classification');
const resource = { kind: 'mcp-tool' as const, workspaceId, serverId: 'issues', toolName: 'read' };
const domain = PolicyDelegationV1Schema.parse({
  id: 'goal-domain',
  kind: 'delegation',
  purpose: 'goal-domain',
  state: 'active',
  author: { kind: 'human', id: humanId },
  authority: { kind: 'human', userId: humanId },
  authoredAt: '2026-10-18T00:00:00Z',
  delegate: { kind: 'agent', id: 'goal-coordinator' },
  source: {
    workspaceId,
    goalId: 'goal',
    intentRevision: 0,
    rootCardId: null,
    commandRequestId: '0193a8b0-0000-7000-8000-000000000002',
  },
  scope: {
    subjects: [{ kind: 'agent', id: 'task-worker' }],
    actions: ['tool.use'],
    resources: [resource],
  },
  lifetime: {
    anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'goal', id: 'goal' },
  },
});
// A-POL-94: a permission can be spent once. The Goal delegation itself has no use count.
const finitePermission = PolicyPermissionV1Schema.parse({
  id: 'one-tool-call',
  kind: 'permission',
  state: 'active',
  effect: 'allow',
  grant: { kind: 'ordinary' },
  author: domain.author,
  authority: domain.authority,
  authoredAt: '2026-10-18T00:00:00Z',
  scope: domain.scope,
  lifetime: { ...domain.lifetime, uses: 1 },
});
const proposal: PolicyProposal = {
  operation: 'mcp.call-tool',
  workspaceId,
  capabilityCallId: testEntityId('cap', 'goal-classification'),
  resource: {
    kind: 'mcp-tool' as const,
    workspaceId: workspaceId,
    serverId: resource.serverId,
    toolName: resource.toolName,
  },
  inputReferences: {
    argumentsDigest: policyDigest({ issue: 1 }),
    catalogRevision: 'current-catalog',
    packageSnapshotId: 'current-package',
    schemaDigest: null,
  },
  inputAttributes: {},
  subject: {
    principal: { kind: 'agent', id: 'task-worker' },
    actor: { kind: 'agent', id: 'task-worker', responsibleUserId: humanId },
    onBehalfOf: null,
    responsibleHumanId: humanId,
    credentialKind: 'worker-package',
    process: {
      workspaceId,
      threadId: testEntityId('th', 'goal-classification'),
      turnId: testEntityId('tu', 'goal-classification'),
    },
  },
};
const destination = {
  kind: 'coordinator',
  workspaceId,
  goalId: 'goal',
  agentId: 'goal-coordinator',
};
const version = policyDigest('reviewer');
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

/** Uses the actual Kernel to distinguish missing human authority from a prohibition. */
function humanKernel(effect: 'allow' | 'missing' | 'prohibited' = 'allow'): PolicyDecision {
  const state: PolicyState = {
    elements: [
      { id: 'human', kind: 'user' },
      { id: 'ua', kind: 'userAttribute' },
      { id: 'target', kind: 'object' },
      { id: 'oa', kind: 'objectAttribute' },
      { id: 'pc', kind: 'policyClass' },
    ],
    assignments: [
      { child: 'human', parent: 'ua' },
      { child: 'ua', parent: 'pc' },
      { child: 'target', parent: 'oa' },
      { child: 'oa', parent: 'pc' },
    ],
    operations: [{ id: 'tool.use', accessRights: ['tool-use'] }],
    associations:
      effect === 'missing'
        ? []
        : [
            {
              id: 'human-grant',
              userAttribute: 'ua',
              targetAttribute: 'oa',
              accessRights: ['tool-use'],
            },
          ],
    prohibitions:
      effect === 'prohibited'
        ? [
            {
              id: 'human-prohibition',
              kind: 'user',
              subject: 'human',
              accessRights: ['tool-use'],
              range: { type: 'disjunctive', include: ['oa'] },
            },
          ]
        : [],
  };
  return evaluateAccess(state, { user: 'human', operation: 'tool.use', target: 'target' });
}

/** Represents already admitted native Goal facts; the test does not replace their evaluator. */
function accessInput(changes: Partial<GoalTaskAccessInput> = {}): GoalTaskAccessInput {
  return {
    domain,
    goalId: 'goal',
    intentRevision: 0,
    subject: proposal.subject,
    responsibleHumanId: humanId,
    resources: [],
    operation: 'tool.use',
    resource,
    humanKernel: humanKernel(),
    ...changes,
  };
}

/** Isolates the existing durable decision owner and its atomic finite-use accounting. */
function fixture(bindings: PolicyDocumentV1['statements'] = []) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-goal-classification-'));
  const coreDb = openCoreDb(root);
  applyMigrations(coreDb);
  // Keep lifecycle barriers on the owner connection, separate from the arrangement handle.
  const identityDb = openCoreDb(root);
  try {
    controlStoreFor(identityDb.sqlite).write((tx) =>
      applyControlBetterAuthInTx(tx, {
        kind: 'human-create',
        requireBootstrap: false,
        record: {
          id: humanId,
          displayName: 'Goal Human',
          email: 'goal-human@example.test',
          emailVerified: false,
          image: null,
          createdAt: new Date(1),
          updatedAt: new Date(1),
          kind: 'human',
          lastSeenAt: null,
          status: 'active',
          disabledAt: null,
        },
      })
    );
  } finally {
    identityDb.sqlite.close();
  }
  coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_registry
         (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
       VALUES (?, ?, 'active', 'active', 1, 1, '2026-10-18T00:00:00Z', '2026-10-18T00:00:00Z')`
    )
    .run(workspaceId, humanId);
  coreDb.sqlite.close();
  const workspaceDb = openWorkspaceDb(root, workspaceId);
  applyScopedMigrations(workspaceDb);
  workspaceDb.sqlite
    .prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
       VALUES (?, 1, 1, '{"kind":"general"}')`
    )
    .run(workspaceId);
  workspaceDb.sqlite.close();
  cleanup.push(async () => {
    await shutdownAllCoreStorageClients();
    rmSync(root, { recursive: true, force: true });
  });
  const document: PolicyDocumentV1 = {
    schemaVersion: 1,
    statements: [domain, finitePermission, ...bindings],
  };
  const statement = { id: finitePermission.id, digest: policyDigest(finitePermission) };
  return {
    workspaceDb: { scope: 'workspace' as const, dataRoot: root, workspaceId },
    document,
    documentScope: 'server' as const,
    proposal,
    resourceSummary: { serverId: 'issues', toolName: 'read' },
    contextSummary: {
      packageSnapshotId: proposal.inputReferences.packageSnapshotId,
      catalogRevision: proposal.inputReferences.catalogRevision,
    },
    authorizationRevision: policyDigest('current-authorization'),
    authorizationUses: [{ statement, limit: 1 }],
    authorCurrent: () => true,
    anchorCurrent: () => true,
    participantAuthorized: () => true,
    stillCurrent: () => true,
  };
}

/** Keeps the pre-existing human failure destination observable at the real interception seam. */
function binding(): PolicyBindingV1 {
  return {
    id: 'required-review',
    kind: 'binding',
    state: 'active',
    author: { kind: 'human', id: humanId },
    authority: { kind: 'human', userId: humanId },
    authoredAt: '2026-10-18T00:00:00Z',
    scope: domain.scope,
    inputDisclosure: domain.scope,
    lifetime: {
      anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId },
    },
    operation: 'mcp.call-tool',
    stage: 'decide',
    mode: 'gate',
    participant: { kind: 'deterministic', id: 'reviewer', version },
    order: 0,
    timeoutMs: 100,
    failure: 'escalate-to-human',
    circuit: { failures: 1, recoveryAfterMs: 60_000 },
  };
}

/**
 * Carries the real producer result without replacing the current Kernel interface.
 * The Kernel fields let the unmodified consumer reach the actual denial for RED.
 */
function evaluate(changes: Partial<GoalTaskAccessInput> = {}) {
  const evaluation = evaluateGoalTaskAccess(accessInput(changes));
  return { ...evaluation.kernel, ...evaluation };
}

describe('Goal Task classification at the final Policy interception seam', () => {
  it('retains the genuine missing-association denial but requests its current Coordinator without spending a use', async () => {
    const input = fixture();
    const final = evaluate();
    expect(final.kernel.effect).toBe('deny');
    expect(final.kernel.reasons[0]?.code).toBe('missing-privilege');
    expect(final.inGoalEnvelope).toBe(true);
    const expectedMatchedAssociations = structuredClone(final.kernel.trace.matchedAssociations);
    const expectedMatchedProhibitions = structuredClone(final.kernel.trace.matchedProhibitions);
    expect(expectedMatchedAssociations).toEqual([]);
    expect(expectedMatchedProhibitions).toEqual([]);
    const decision = await new PolicyInterception().decide({ ...input, finalKernel: () => final });
    const row = (
      await listWorkspacePermissionDecisionsOffMain(
        input.workspaceDb.dataRoot,
        workspaceId,
        CORE_CALLER
      )
    ).find((value) => value.decisionId === decision.decisionId);
    expect(row).toMatchObject({
      contextSummary: {
        kernelTrace: {
          matchedAssociations: expectedMatchedAssociations,
          matchedProhibitions: expectedMatchedProhibitions,
        },
      },
      mediation: {
        kernel: { effect: 'deny', reason: 'missing-privilege' },
        invocations: [],
        consumedStatements: [],
      },
    });
    expect(
      await readPolicyStatementUseCountOffMain(
        input.workspaceDb.dataRoot,
        { kind: 'workspace', workspaceId },
        input.authorizationUses[0]!.statement
      )
    ).toBe(0);
    expect(decision.result).toBe('require_escalation');
    expect(decision).toMatchObject({ escalation: destination });
    expect(row).toMatchObject({ result: 'require_escalation', reasonCode: 'require_approval' });
  });

  it.each(['task', 'no-goal'] as const)(
    'keeps the ordinary %s allow path and final use unchanged',
    async (mode) => {
      const input = fixture();
      const decision = await new PolicyInterception().decide({
        ...input,
        proposal:
          mode === 'no-goal'
            ? {
                ...input.proposal,
                subject: {
                  ...input.proposal.subject,
                  principal: { kind: 'human', id: humanId },
                },
              }
            : input.proposal,
        authorizationUses: mode === 'task' ? input.authorizationUses : [],
        finalKernel: () => (mode === 'task' ? evaluate({ resources: [resource] }) : humanKernel()),
      });
      expect(decision.result).toBe('allow');
      expect(decision).not.toHaveProperty('escalation');
      expect(
        await readPolicyStatementUseCountOffMain(
          input.workspaceDb.dataRoot,
          { kind: 'workspace', workspaceId },
          input.authorizationUses[0]!.statement
        )
      ).toBe(mode === 'task' ? 1 : 0);
    }
  );

  it.each([
    ['missing domain', { domain: null }],
    ['inactive domain', { domain: { ...domain, state: 'inactive' as const } }],
    [
      'work that moved outside the delegated part',
      {
        domain: { ...domain, source: { ...domain.source, rootCardId: 'maps' } },
        currentCardPath: ['coast', 'notes', 'edition'],
      },
    ],
    ['outside resource', { resource: { ...resource, toolName: 'write' } }],
    ['outside operation', { operation: 'workspace.read' }],
    ['missing process', { subject: { ...proposal.subject, process: null } }],
    [
      'contradictory Worker',
      {
        subject: {
          ...proposal.subject,
          actor: { kind: 'agent' as const, id: 'other-worker', responsibleUserId: humanId },
        },
      },
    ],
    [
      'contradictory responsibility',
      { responsibleHumanId: testEntityId('usr', 'different-human') },
    ],
    [
      'contradictory Workspace',
      {
        subject: {
          ...proposal.subject,
          process: {
            ...proposal.subject.process!,
            workspaceId: testEntityId('ws', 'different-workspace'),
          },
        },
      },
    ],
  ] satisfies [string, Partial<GoalTaskAccessInput>][])(
    'does not route %s to the Coordinator',
    async (_name, changes) => {
      const input = fixture();
      const final = evaluate(changes);
      expect(final.inGoalEnvelope).toBe(false);
      const decision = await new PolicyInterception().decide({
        ...input,
        finalKernel: () => final,
      });
      expect(decision.result).toBe('deny');
      expect(decision).not.toHaveProperty('escalation');
      expect(
        await readPolicyStatementUseCountOffMain(
          input.workspaceDb.dataRoot,
          { kind: 'workspace', workspaceId },
          input.authorizationUses[0]!.statement
        )
      ).toBe(0);
    }
  );

  it.each(['missing', 'prohibited'] as const)(
    'preserves the current human %s refusal and its real Kernel evidence',
    async (effect) => {
      const input = fixture();
      const currentHuman = humanKernel(effect);
      const expectedAssociations = effect === 'prohibited' ? ['human-grant'] : [];
      const expectedProhibitions = effect === 'prohibited' ? ['human-prohibition'] : [];
      expect(currentHuman.effect).toBe('deny');
      expect(currentHuman.trace.matchedAssociations).toEqual(expectedAssociations);
      expect(currentHuman.trace.matchedProhibitions).toEqual(expectedProhibitions);
      const final = evaluate({ humanKernel: currentHuman });
      expect(final.inGoalEnvelope).toBe(true);
      expect(final.kernel).toEqual(currentHuman);
      const decision = await new PolicyInterception().decide({
        ...input,
        finalKernel: () => final,
      });
      expect(decision.result).toBe('deny');
      expect(decision).not.toHaveProperty('escalation');
      const row = (
        await listWorkspacePermissionDecisionsOffMain(
          input.workspaceDb.dataRoot,
          workspaceId,
          CORE_CALLER
        )
      ).find((value) => value.decisionId === decision.decisionId);
      expect(row).toMatchObject({
        reasonCode: effect === 'prohibited' ? 'prohibited' : 'not_granted',
        contextSummary: {
          kernelTrace: {
            matchedAssociations: expectedAssociations,
            matchedProhibitions: expectedProhibitions,
          },
        },
      });
    }
  );

  it('keeps a human-only approval condition as the destination of the same missing Task association', async () => {
    const input = fixture();
    const document = withHumanMcpApproval(input);
    const permissions = selectHumanToolConditions({
      document,
      proposal: { ...proposal, workspaceId, serverId: 'issues', toolName: 'read' },
    });
    const decision = await new PolicyInterception().decide({
      ...input,
      document,
      permissions,
      finalKernel: () => evaluate(),
    });
    expect(decision.result).toBe('require_approval');
    expect(decision).not.toHaveProperty('escalation');
    expect(
      await readPolicyStatementUseCountOffMain(
        input.workspaceDb.dataRoot,
        { kind: 'workspace', workspaceId },
        input.authorizationUses[0]!.statement
      )
    ).toBe(0);
  });

  it('gives unavailable for a reviewing-Agent binding without invoking the deterministic participant, even when id and version match', async () => {
    const declaration = {
      id: 'principal:reviewer',
      kind: 'agent-principal' as const,
      agentId: 'reviewer',
      author: { kind: 'human' as const, id: humanId },
      authority: { kind: 'human' as const, userId: humanId },
      authoredAt: '2026-10-18T00:00:00Z',
      state: 'active' as const,
      creator: { kind: 'human' as const, id: humanId },
      responsibleHumanId: humanId,
      responsibility: { kind: 'human' as const, id: humanId },
      scope: { ...domain.scope, subjects: [{ kind: 'agent' as const, id: 'reviewer' }] },
      lifetime: {
        anchor: {
          owner: { kind: 'workspace' as const, workspaceId },
          kind: 'workspace',
          id: workspaceId,
        },
      },
    };
    const input = fixture([
      declaration,
      {
        ...binding(),
        participant: { kind: 'agent', id: 'reviewer', version: policyDigest(declaration) },
      },
    ]);
    let called = false;
    const pipeline = new PolicyInterception({
      id: 'reviewer',
      version: policyDigest(declaration),
      invoke: async () => {
        called = true;
        return { decision: 'allow' };
      },
    });
    await pipeline.decide({ ...input, finalKernel: () => evaluate() });
    expect(called).toBe(false);
    const rows = await listWorkspacePermissionDecisionsOffMain(
      input.workspaceDb.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const gate = rows.find((value) => value.mediation?.role === 'gate');
    expect(
      (await listWorkspaceAuditEvents(input.workspaceDb.dataRoot, workspaceId, CORE_CALLER)).find(
        (event) => event.permissionDecisionId === gate?.decisionId
      )
    ).toMatchObject({
      policyInvocation: { outcome: 'unavailable' },
    });
  });

  it.each(['deny', 'failure'] as const)(
    'keeps participant %s ahead of Coordinator routing and evaluates the real Kernel last',
    async (outcome) => {
      const input = fixture([binding()]);
      const order: string[] = [];
      const pipeline = new PolicyInterception({
        id: 'reviewer',
        version,
        invoke: async () => {
          order.push('participant');
          if (outcome === 'failure') throw new Error('required participant unavailable');
          return { decision: 'deny' };
        },
      });
      const decision = await pipeline.decide({
        ...input,
        finalKernel: () => {
          order.push('kernel');
          return evaluate();
        },
      });
      expect(order).toEqual(['participant', 'kernel']);
      expect(decision).not.toHaveProperty('escalation');
      const rows = await listWorkspacePermissionDecisionsOffMain(
        input.workspaceDb.dataRoot,
        workspaceId,
        CORE_CALLER
      );
      const gate = rows.find((value) => value.mediation?.role === 'gate');
      expect(gate).toMatchObject({
        result: outcome === 'deny' ? 'deny' : 'require_escalation',
      });
      expect(
        (await listWorkspaceAuditEvents(input.workspaceDb.dataRoot, workspaceId, CORE_CALLER)).find(
          (event) => event.permissionDecisionId === gate?.decisionId
        )
      ).toMatchObject({
        policyInvocation: { outcome: outcome === 'deny' ? 'completed' : 'error' },
      });
      expect(rows.find((value) => value.decisionId === decision.decisionId)).toMatchObject({
        mediation: {
          kernel: { effect: 'deny', reason: 'missing-privilege' },
          invocations: [{ kind: 'decision' }],
          consumedStatements: [],
        },
      });
      expect(decision.result).toBe(outcome === 'deny' ? 'deny' : 'require_escalation');
    }
  );

  it.each(['unknown-operation', 'stale', 'unavailable'] as const)(
    'fails closed on %s instead of requesting a Coordinator',
    async (fault) => {
      const input = fixture();
      const decision = await new PolicyInterception().decide({
        ...input,
        stillCurrent: () => fault !== 'stale',
        finalKernel: () => {
          if (fault === 'unavailable') throw new Error('current Goal read unavailable');
          return evaluate(fault === 'unknown-operation' ? { operation: 'unknown.operation' } : {});
        },
      });
      expect(decision.result).toBe('error');
      expect(decision).not.toHaveProperty('escalation');
      expect(
        await readPolicyStatementUseCountOffMain(
          input.workspaceDb.dataRoot,
          { kind: 'workspace', workspaceId },
          input.authorizationUses[0]!.statement
        )
      ).toBe(0);
    }
  );

  it('requires a new current evaluation after a Coordinator grant before any finite use is spent', async () => {
    const input = fixture();
    const pipeline = new PolicyInterception();
    const missing = await pipeline.decide({ ...input, finalKernel: () => evaluate() });
    expect.soft(missing.result).toBe('require_escalation');
    expect.soft(missing).toMatchObject({ escalation: destination });
    expect(
      await readPolicyStatementUseCountOffMain(
        input.workspaceDb.dataRoot,
        { kind: 'workspace', workspaceId },
        input.authorizationUses[0]!.statement
      )
    ).toBe(0);
    const permission = PolicyPermissionV1Schema.parse({
      id: 'task-extension',
      kind: 'permission',
      state: 'active',
      effect: 'allow',
      grant: { kind: 'ordinary' },
      author: domain.delegate,
      authority: { kind: 'delegation', statement: { id: domain.id, digest: policyDigest(domain) } },
      authoredAt: '2026-10-18T00:00:00Z',
      scope: domain.scope,
      lifetime: domain.lifetime,
    });
    const current = await pipeline.decide({
      ...input,
      finalKernel: () => evaluate({ permissions: [permission] }),
    });
    expect(current.result).toBe('allow');
    expect(current).not.toHaveProperty('escalation');
    expect(
      await readPolicyStatementUseCountOffMain(
        input.workspaceDb.dataRoot,
        { kind: 'workspace', workspaceId },
        input.authorizationUses[0]!.statement
      )
    ).toBe(1);
  });

  it('stores NULL evaluatedRules for unregistered kernel decisions, kernel errors, stale evaluations, and mid-evaluation digest conflicts without losing refusals', async () => {
    const input = fixture();
    const pipeline = new PolicyInterception();
    const registeredAllow = evaluatePolicyKernel({
      facts: {
        userId: humanId,
        activeUser: true,
        administrator: false,
        credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
      },
      target: { kind: 'workspace', workspaceId, active: true, membership: 'member' },
      operation: 'tool.use',
      mutating: false,
    });

    // 1. Unregistered PolicyDecision (from raw evaluateAccess, not evaluatePolicyKernel) -> NULL.
    const unregistered = await pipeline.decide({
      ...input,
      finalKernel: () => humanKernel('allow'),
    });
    expect(unregistered.evaluatedRules).toBeUndefined();

    // 2. Kernel threw (unreadable Policy / error path) -> refusal recorded with NULL, not [].
    const errored = await pipeline.decide({
      ...input,
      finalKernel: () => {
        throw new Error('Policy unreadable during evaluation');
      },
    });
    expect(errored.result).toBe('error');
    expect(errored.evaluatedRules).toBeUndefined();

    // 3. Stale evaluation (!stillCurrent()) -> refusal recorded with NULL even when kernel ran,
    // and comparing the persisted row stays unknown (rules: null, no rulesTruncated).
    const stale = await pipeline.decide({
      ...input,
      stillCurrent: () => false,
      finalKernel: () => registeredAllow,
    });
    expect(stale.result).toBe('error');
    expect(stale.evaluatedRules).toBeUndefined();
    const persistedAfterStale = await listWorkspacePermissionDecisionsOffMain(
      input.workspaceDb.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const staleRow = persistedAfterStale.find((row) => row.decisionId === stale.decisionId)!;
    expect(staleRow.evaluatedRules).toBeUndefined();
    const comparedStale = comparePermissionDecisionRules(staleRow, {
      server: input.document,
      workspace: null,
    });
    expect(comparedStale).toEqual({ rules: null });
    expect('rulesTruncated' in comparedStale).toBe(false);

    // 3b. Returned kernel diagnostic (missing-operation) -> never registered as [], stored NULL,
    // and compares as unknown (rules: null, no rulesTruncated).
    const diagnosticKernel = evaluatePolicyKernel({
      facts: {
        userId: humanId,
        activeUser: true,
        administrator: false,
        credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
      },
      target: { kind: 'workspace', workspaceId, active: true, membership: 'member' },
      operation: 'unknown.operation',
      mutating: false,
    });
    expect(diagnosticKernel.reasons).toEqual([
      { code: 'missing-operation', operation: 'unknown.operation' },
    ]);
    const diagnosticDecision = await pipeline.decide({
      ...input,
      stillCurrent: () => true,
      finalKernel: () => diagnosticKernel,
    });
    expect(diagnosticDecision.result).toBe('error');
    expect(diagnosticDecision.evaluatedRules).toBeUndefined();
    const persistedAfterDiagnostic = await listWorkspacePermissionDecisionsOffMain(
      input.workspaceDb.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const diagnosticRow = persistedAfterDiagnostic.find(
      (row) => row.decisionId === diagnosticDecision.decisionId
    )!;
    expect(diagnosticRow.evaluatedRules).toBeUndefined();
    const comparedDiagnostic = comparePermissionDecisionRules(diagnosticRow, {
      server: input.document,
      workspace: null,
    });
    expect(comparedDiagnostic).toEqual({ rules: null });
    expect('rulesTruncated' in comparedDiagnostic).toBe(false);

    // 4. Policy changed between gate and kernel (same document + statementId, two distinct digests) ->
    // refusal still recorded with NULL instead of throwing and losing the refusal.
    const conflictGate = { ...binding(), id: 'shared-conflict-rule' };
    const conflictInput = fixture([conflictGate]);
    const conflictingProhibitionDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'shared-conflict-rule',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          author: { kind: 'human', id: humanId },
          authority: { kind: 'human', userId: humanId },
          authoredAt: '2026-10-18T00:00:00Z',
          grant: { kind: 'ordinary' },
          scope: {
            subjects: [{ kind: 'human', id: humanId }],
            actions: ['tool.use'],
            resources: [
              {
                kind: 'container',
                container: {
                  owner: { kind: 'workspace', workspaceId },
                  kind: 'workspace',
                  id: workspaceId,
                },
              },
            ],
          },
          lifetime: {
            anchor: {
              owner: { kind: 'workspace', workspaceId },
              kind: 'workspace',
              id: workspaceId,
            },
          },
        },
      ],
    };
    const conflictPipeline = new PolicyInterception({
      id: 'reviewer',
      version,
      invoke: async () => ({ decision: 'deny' }),
    });
    const conflictDecision = await conflictPipeline.decide({
      ...conflictInput,
      stillCurrent: () => true,
      finalKernel: () =>
        evaluatePolicyKernel({
          facts: {
            userId: humanId,
            activeUser: true,
            administrator: false,
            credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
          },
          target: { kind: 'workspace', workspaceId, active: true, membership: 'member' },
          operation: 'tool.use',
          mutating: true,
          policy: {
            document: conflictingProhibitionDoc,
            documentScope: 'server',
            subject: {
              principal: { kind: 'human', id: humanId },
              onBehalfOf: null,
              actor: { kind: 'user', id: humanId },
              process: null,
              credentialKind: 'session',
              responsibleHumanId: humanId,
            },
            now: Date.now(),
            authorCurrent: () => true,
            anchorCurrent: () => true,
          },
        }),
    });
    expect(conflictDecision.result).toBe('deny');
    expect(conflictDecision.evaluatedRules).toBeUndefined();

    const rows = await listWorkspacePermissionDecisionsOffMain(
      input.workspaceDb.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    for (const id of [unregistered.decisionId, errored.decisionId, stale.decisionId]) {
      const row = rows.find((entry) => entry.decisionId === id);
      expect(row, id).toBeDefined();
      expect(row?.evaluatedRules, id).toBeUndefined();
    }
    const conflictRows = await listWorkspacePermissionDecisionsOffMain(
      conflictInput.workspaceDb.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const conflictRow = conflictRows.find(
      (entry) => entry.decisionId === conflictDecision.decisionId
    );
    expect(conflictRow).toBeDefined();
    expect(conflictRow?.result).toBe('deny');
    expect(conflictRow?.evaluatedRules).toBeUndefined();
  });

  it('marks only the refusing active gate as decided and allowing active gates as matched', async () => {
    const gateAllow = { ...binding(), id: 'gate-allow', order: 0 };
    const gateDeny = { ...binding(), id: 'gate-deny', order: 1 };
    const input = fixture([gateAllow, gateDeny]);
    const pipeline = new PolicyInterception({
      id: 'reviewer',
      version,
      invoke: async ({ binding: currentBinding }) => ({
        decision: currentBinding.id === 'gate-allow' ? 'allow' : 'deny',
      }),
    });
    const registeredAllow = evaluatePolicyKernel({
      facts: {
        userId: humanId,
        activeUser: true,
        administrator: false,
        credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
      },
      target: { kind: 'workspace', workspaceId, active: true, membership: 'member' },
      operation: 'tool.use',
      mutating: false,
    });
    const decision = await pipeline.decide({
      ...input,
      authorizationUses: [],
      finalKernel: () => registeredAllow,
    });
    expect(decision.result).toBe('deny');
    expect(decision.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        {
          document: 'server',
          statementId: 'gate-deny',
          digest: policyDigest(gateDeny),
          role: 'decided',
        },
        {
          document: 'server',
          statementId: 'gate-allow',
          digest: policyDigest(gateAllow),
          role: 'matched',
        },
      ],
      truncated: false,
    });
    const rows = await listWorkspacePermissionDecisionsOffMain(
      input.workspaceDb.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const stored = rows.find((entry) => entry.decisionId === decision.decisionId);
    expect(stored?.evaluatedRules).toEqual(decision.evaluatedRules);
  });
});
