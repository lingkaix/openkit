import type { PolicyDocumentV1 } from '@openkit/protocol';
import { effectivePolicyStatementDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import {
  compareEnvironmentDefaults,
  compareImageLayouts,
} from '../administration/operations-agent.js';
import { redactOperationsText } from '../administration/operations-redaction.js';
import {
  describeWorkerEnvironmentMaintenanceGrant,
  evaluateOperationsAgentOperation,
  evaluateOperationsAgentStart,
  OPERATIONS_AGENT_OPERATIONS,
  type OperationsAgentOperation,
} from './operations-agent-policy.js';
import { validatePolicyDocument } from './statements.js';

const ADMIN_ID = 'usr_00000000-0000-7000-8000-000000000001';
const ADMIN_2_ID = 'usr_00000000-0000-7000-8000-000000000002';
const AGENT_ID = 'codex';
const OTHER_AGENT_ID = 'claude';
const NOW = Date.parse('2026-12-26T12:00:00.000Z');

function maintenanceStatement(
  options: {
    readonly id?: string;
    readonly agentId?: string;
    readonly authorId?: string;
    readonly state?: 'active' | 'inactive';
    readonly notAfter?: string;
    readonly agentOperations?: unknown;
  } = {}
): PolicyDocumentV1['statements'][number] {
  const agentId = options.agentId ?? AGENT_ID;
  const authorId = options.authorId ?? ADMIN_ID;
  const grant =
    options.agentOperations === undefined
      ? { kind: 'worker-environment-maintenance' }
      : { kind: 'worker-environment-maintenance', agentOperations: options.agentOperations };
  return {
    id: options.id ?? 'wenv-maintenance-codex',
    kind: 'permission',
    state: options.state ?? 'active',
    effect: 'allow',
    grant,
    author: { kind: 'human', id: authorId },
    authority: { kind: 'human', userId: authorId },
    authoredAt: '2026-12-26T00:00:00.000Z',
    scope: {
      subjects: [{ kind: 'human', id: authorId }],
      actions: ['worker-environment.maintenance-apply'],
      resources: [
        {
          kind: 'container',
          container: { owner: { kind: 'server' }, kind: 'agent', id: agentId },
        },
      ],
    },
    lifetime: {
      anchor: { owner: { kind: 'server' }, kind: 'agent', id: agentId },
      ...(options.notAfter ? { notAfter: options.notAfter } : {}),
    },
  } as unknown as PolicyDocumentV1['statements'][number];
}

function doc(...statements: PolicyDocumentV1['statements'][number][]): PolicyDocumentV1 {
  return { schemaVersion: 1, statements };
}

describe('operations agent Policy Kernel evaluation (A-POL-64)', () => {
  it('admits only a nonempty, unique list of known operations when the grant lists them', () => {
    for (const agentOperations of [undefined, ['status']]) {
      const document = doc(maintenanceStatement({ agentOperations }));
      expect(validatePolicyDocument(document)).toEqual(document);
    }
    for (const agentOperations of [[], ['status', 'status'], ['activate']]) {
      const document = doc(maintenanceStatement({ agentOperations }));
      expect(() => validatePolicyDocument(document)).toThrow();
    }
  });

  it('refuses starting when agentOperations is absent (pre-upgrade or mechanical-only statement)', () => {
    const statement = maintenanceStatement();
    const document = doc(statement);
    const startDecision = evaluateOperationsAgentStart(document, AGENT_ID, NOW, () => true);
    expect(startDecision).toMatchObject({
      effect: 'deny',
      reason: 'no_permission',
    });
    expect(startDecision.evaluatedRules?.entries).toEqual([
      {
        document: 'server',
        statementId: statement.id,
        digest: effectivePolicyStatementDigest(statement, document),
        role: 'matched',
      },
    ]);
    for (const op of OPERATIONS_AGENT_OPERATIONS) {
      expect(
        evaluateOperationsAgentOperation(document, AGENT_ID, op, NOW, () => true)
      ).toMatchObject({
        effect: 'deny',
        reason: 'no_permission',
      });
    }
    expect(describeWorkerEnvironmentMaintenanceGrant(AGENT_ID)).toContain(
      'No autonomous operations agent is permitted to start.'
    );
  });

  it('refuses starting when any of status, image-diff, or failed-step is missing', () => {
    const partialLists: OperationsAgentOperation[][] = [
      ['status', 'image-diff'],
      ['status', 'failed-step'],
      ['image-diff', 'failed-step'],
      ['server-knowledge', 'propose-server-knowledge-finding'],
    ];
    for (const list of partialLists) {
      const document = doc(maintenanceStatement({ agentOperations: list }));
      expect(evaluateOperationsAgentStart(document, AGENT_ID, NOW, () => true).effect).toBe('deny');
      expect(describeWorkerEnvironmentMaintenanceGrant(AGENT_ID, list)).toContain(
        'cannot start because status, image-diff, and failed-step are not all listed'
      );
    }
  });

  it('A-POL-64 Case 1: allows only operations named in agentOperations even when the author is a full administrator', () => {
    const statement = maintenanceStatement({
      agentOperations: ['status', 'image-diff', 'failed-step'],
    });
    const document = doc(statement);
    const expectedDigest = effectivePolicyStatementDigest(statement, document);
    const started = evaluateOperationsAgentStart(document, AGENT_ID, NOW, () => true);
    expect(started).toMatchObject({
      effect: 'allow',
      responsibleUserId: ADMIN_ID,
      statementId: statement.id,
      statementDigest: expectedDigest,
    });
    expect(started.evaluatedRules?.entries).toEqual([
      { document: 'server', statementId: statement.id, digest: expectedDigest, role: 'decided' },
    ]);

    for (const allowed of ['status', 'image-diff', 'failed-step'] as const) {
      const decision = evaluateOperationsAgentOperation(
        document,
        AGENT_ID,
        allowed,
        NOW,
        () => true
      );
      expect(decision.effect).toBe('allow');
    }
    for (const omitted of ['server-knowledge', 'propose-server-knowledge-finding'] as const) {
      const decision = evaluateOperationsAgentOperation(
        document,
        AGENT_ID,
        omitted,
        NOW,
        () => true
      );
      expect(decision).toMatchObject({
        effect: 'deny',
        reason: 'operation_not_granted',
      });
      expect(decision.evaluatedRules?.entries).toEqual([
        { document: 'server', statementId: statement.id, digest: expectedDigest, role: 'matched' },
      ]);
    }
    const otherAgent = evaluateOperationsAgentStart(document, OTHER_AGENT_ID, NOW, () => true);
    expect(otherAgent.effect).toBe('deny');
    expect(otherAgent.evaluatedRules?.entries).toEqual([]);
  });

  it('allows optional server-knowledge independently from propose-server-knowledge-finding and derives approval text from the same list', () => {
    const ops: OperationsAgentOperation[] = [
      'status',
      'image-diff',
      'failed-step',
      'server-knowledge',
    ];
    const document = doc(maintenanceStatement({ agentOperations: ops }));
    expect(
      evaluateOperationsAgentOperation(document, AGENT_ID, 'server-knowledge', NOW, () => true)
        .effect
    ).toBe('allow');
    expect(
      evaluateOperationsAgentOperation(
        document,
        AGENT_ID,
        'propose-server-knowledge-finding',
        NOW,
        () => true
      )
    ).toMatchObject({
      effect: 'deny',
      reason: 'operation_not_granted',
    });

    const text = describeWorkerEnvironmentMaintenanceGrant(AGENT_ID, ops);
    expect(text).toContain('may start when judgment is needed');
    expect(text).toContain('status');
    expect(text).toContain('image-diff');
    expect(text).toContain('failed-step');
    expect(text).toContain('server-knowledge');
    expect(text).not.toContain('propose-server-knowledge-finding');

    // Propose approval text explicitly tells the administrator that the Knowledge Manager reads
    // Server Knowledge to place the finding while the operations agent gets only outcome + ref.
    const proposeText = describeWorkerEnvironmentMaintenanceGrant(AGENT_ID, [
      'status',
      'image-diff',
      'failed-step',
      'propose-server-knowledge-finding',
    ]);
    expect(proposeText).toContain('Knowledge Manager reads Server Knowledge to place the finding');
    expect(proposeText).toContain('only the outcome and Proposal reference');
  });

  it('denies on statement expiry, inactive/demoted author, removed pinned rule, or malformed agentOperations', () => {
    const expiredStmt = maintenanceStatement({
      agentOperations: ['status', 'image-diff', 'failed-step'],
      notAfter: '2026-12-26T11:59:59.000Z',
    });
    const expired = doc(expiredStmt);
    const expiredDecision = evaluateOperationsAgentStart(expired, AGENT_ID, NOW, () => true);
    expect(expiredDecision).toMatchObject({
      effect: 'deny',
      reason: 'permission_expired',
    });
    expect(expiredDecision.evaluatedRules?.entries).toEqual([
      {
        document: 'server',
        statementId: expiredStmt.id,
        digest: effectivePolicyStatementDigest(expiredStmt, expired),
        role: 'matched',
      },
    ]);

    const validStmt = maintenanceStatement({
      agentOperations: ['status', 'image-diff', 'failed-step'],
    });
    const valid = doc(validStmt);
    const inactiveDecision = evaluateOperationsAgentStart(valid, AGENT_ID, NOW, () => false);
    expect(inactiveDecision).toMatchObject({
      effect: 'deny',
      reason: 'permission_author_inactive',
    });
    expect(inactiveDecision.evaluatedRules?.entries).toEqual([
      {
        document: 'server',
        statementId: validStmt.id,
        digest: effectivePolicyStatementDigest(validStmt, valid),
        role: 'matched',
      },
    ]);

    // Another rule that would allow the operation does not replace the pinned one that is gone.
    const otherRule = doc(
      maintenanceStatement({
        id: 'another-rule',
        agentOperations: [...OPERATIONS_AGENT_OPERATIONS],
      })
    );
    expect(
      evaluateOperationsAgentOperation(otherRule, AGENT_ID, 'status', NOW, () => true).effect
    ).toBe('allow');
    const removedDecision = evaluateOperationsAgentOperation(
      otherRule,
      AGENT_ID,
      'status',
      NOW,
      () => true,
      {
        responsibleUserId: ADMIN_ID,
        statementId: validStmt.id,
        statementDigest: effectivePolicyStatementDigest(validStmt, valid),
      }
    );
    expect(removedDecision.effect).toBe('deny');
    expect(removedDecision.evaluatedRules?.entries).toEqual([]);

    const start = ['status', 'image-diff', 'failed-step'];
    for (const bad of [[], [...start, 'status'], [...start, 'unknown-op']]) {
      const malformed = doc(maintenanceStatement({ agentOperations: bad }));
      expect(evaluateOperationsAgentStart(malformed, AGENT_ID, NOW, () => true).effect).toBe(
        'deny'
      );
    }
  });

  it('refuses on agent-principal Server Knowledge prohibition, group prohibition, demoted-admin prohibition (A-POL-93), and quarantine', () => {
    const allow = maintenanceStatement({
      agentOperations: [...OPERATIONS_AGENT_OPERATIONS],
    });

    // (1) Prohibition targeting the narrowed agent principal (`assistant`) on Server Knowledge.
    const agentPrincipalKnowledgeProhibition: PolicyDocumentV1['statements'][number] = {
      id: 'deny-agent-server-knowledge',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: ADMIN_ID },
      authority: { kind: 'human', userId: ADMIN_ID },
      authoredAt: '2026-12-26T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'agent', id: 'assistant' }],
        actions: ['knowledge.read'],
        resources: [
          {
            kind: 'container',
            container: { owner: { kind: 'server' }, kind: 'knowledge', id: 'server' },
          },
        ],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
    };
    const withAgentDeny = doc(allow, agentPrincipalKnowledgeProhibition);
    expect(
      evaluateOperationsAgentOperation(withAgentDeny, AGENT_ID, 'status', NOW, () => true).effect
    ).toBe('allow');
    const agentDeny = evaluateOperationsAgentOperation(
      withAgentDeny,
      AGENT_ID,
      'server-knowledge',
      NOW,
      () => true
    );
    expect(agentDeny).toMatchObject({ effect: 'deny', reason: 'prohibited' });
    expect(agentDeny.evaluatedRules?.entries).toContainEqual({
      document: 'server',
      statementId: agentPrincipalKnowledgeProhibition.id,
      digest: effectivePolicyStatementDigest(agentPrincipalKnowledgeProhibition, withAgentDeny),
      role: 'decided',
    });

    // (2) Prohibition through a Policy group (digest uses effectivePolicyStatementDigest).
    const groupProhibitStmt: PolicyDocumentV1['statements'][number] = {
      id: 'deny-group-maintenance',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: ADMIN_2_ID },
      authority: { kind: 'human', userId: ADMIN_2_ID },
      authoredAt: '2026-12-26T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'group', id: 'paused-ops-admins' }],
        actions: ['worker-environment.maintenance-apply'],
        resources: [
          {
            kind: 'container',
            container: { owner: { kind: 'server' }, kind: 'agent', id: AGENT_ID },
          },
        ],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'agent', id: AGENT_ID } },
    };
    const groupProhibition: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'paused-ops-admins', members: [ADMIN_ID] }],
      statements: [allow, groupProhibitStmt],
    };
    const groupDeny = evaluateOperationsAgentStart(groupProhibition, AGENT_ID, NOW, () => true);
    expect(groupDeny).toMatchObject({ effect: 'deny', reason: 'prohibited' });
    expect(groupDeny.evaluatedRules?.entries).toContainEqual({
      document: 'server',
      statementId: groupProhibitStmt.id,
      digest: effectivePolicyStatementDigest(groupProhibitStmt, groupProhibition),
      role: 'decided',
    });

    // (3) Prohibition written by an administrator who has since lost the right STILL refuses (A-POL-93).
    const demotedAdminProhibit: PolicyDocumentV1['statements'][number] = {
      id: 'deny-by-former-admin',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: ADMIN_2_ID },
      authority: { kind: 'human', userId: ADMIN_2_ID },
      authoredAt: '2026-12-26T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'human', id: ADMIN_ID }],
        actions: ['knowledge.read'],
        resources: [
          {
            kind: 'container',
            container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
          },
        ],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
    };
    const withFormerAdminProhibit = doc(allow, demotedAdminProhibit);
    // ADMIN_ID is still current; ADMIN_2_ID lost administrator authority.
    const formerAdminDeny = evaluateOperationsAgentOperation(
      withFormerAdminProhibit,
      AGENT_ID,
      'server-knowledge',
      NOW,
      (id) => id === ADMIN_ID
    );
    expect(formerAdminDeny).toMatchObject({ effect: 'deny', reason: 'prohibited' });
    expect(formerAdminDeny.evaluatedRules?.entries).toContainEqual({
      document: 'server',
      statementId: demotedAdminProhibit.id,
      digest: effectivePolicyStatementDigest(demotedAdminProhibit, withFormerAdminProhibit),
      role: 'decided',
    });

    // (4) Quarantine refuses and names the original quarantine statement as decided.
    const quarantine: PolicyDocumentV1['statements'][number] = {
      id: 'quarantine-codex',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: ADMIN_ID },
      authority: { kind: 'human', userId: ADMIN_ID },
      authoredAt: '2026-12-26T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'human', id: ADMIN_ID }],
        actions: ['worker-environment.maintenance-apply'],
        resources: [
          {
            kind: 'container',
            container: { owner: { kind: 'server' }, kind: 'agent', id: AGENT_ID },
          },
        ],
      },
      lifetime: {
        anchor: { owner: { kind: 'server' }, kind: 'quarantine', id: 'quarantine-1' },
      },
    };
    const withQuarantine = doc(allow, quarantine);
    const quarantineDeny = evaluateOperationsAgentStart(withQuarantine, AGENT_ID, NOW, () => true);
    expect(quarantineDeny).toMatchObject({ effect: 'deny', reason: 'prohibited' });
    expect(quarantineDeny.evaluatedRules?.entries).toContainEqual({
      document: 'server',
      statementId: quarantine.id,
      digest: effectivePolicyStatementDigest(quarantine, withQuarantine),
      role: 'decided',
    });
  });

  it('compares image defaults and layouts accurately and reports unavailable snapshots instead of empty maps', () => {
    expect(compareEnvironmentDefaults({ LANG: 'C.UTF-8' }, { LANG: 'C.UTF-8' })).toEqual({
      status: 'compared',
      changed: false,
      addedKeys: [],
      removedKeys: [],
      changedKeys: [],
    });
    expect(
      compareEnvironmentDefaults(
        { LANG: 'C.UTF-8', OLD: '1', SAME: 'x' },
        { LANG: 'en_US.UTF-8', NEW: '1', SAME: 'x' }
      )
    ).toEqual({
      status: 'compared',
      changed: true,
      addedKeys: ['NEW'],
      removedKeys: ['OLD'],
      changedKeys: ['LANG'],
    });
    expect(compareEnvironmentDefaults(null, { LANG: 'C.UTF-8' })).toMatchObject({
      status: 'unavailable',
      currentAvailable: false,
      targetAvailable: true,
    });
    expect(compareEnvironmentDefaults({ LANG: 'C.UTF-8' }, null)).toMatchObject({
      status: 'unavailable',
      currentAvailable: true,
      targetAvailable: false,
    });

    const layoutOnly = compareImageLayouts(
      { layoutDigest: 'sha256:aaa', platform: 'linux/amd64', targets: ['workspace'] },
      { layoutDigest: 'sha256:bbb', platform: 'linux/amd64', targets: ['workspace', 'cache'] }
    );
    expect(layoutOnly).toEqual({
      status: 'compared',
      changed: true,
      currentLayoutDigest: 'sha256:aaa',
      targetLayoutDigest: 'sha256:bbb',
      currentPlatform: 'linux/amd64',
      targetPlatform: 'linux/amd64',
      addedTargets: ['cache'],
      removedTargets: [],
    });
    expect(
      compareImageLayouts(
        { layoutDigest: 'sha256:aaa', platform: 'linux/amd64', targets: ['workspace'] },
        null
      )
    ).toMatchObject({
      status: 'unavailable',
      currentAvailable: true,
      targetAvailable: false,
    });
  });

  it('scrubs private Host mount paths and private addresses while keeping OCI digests and platforms intact', () => {
    const raw =
      'Image sha256:abcdef0123456789 (linux/amd64) failed mounting /mnt/private-host-store/openkit/data and C:\\Users\\ops\\secret-mount from 10.20.30.40:8080 via unix:///var/run/docker.sock.';
    const cleaned = redactOperationsText(raw);
    expect(cleaned).toContain('sha256:abcdef0123456789');
    expect(cleaned).toContain('linux/amd64');
    expect(cleaned).not.toContain('/mnt/private-host-store');
    expect(cleaned).not.toContain('C:\\Users\\ops');
    expect(cleaned).not.toContain('10.20.30.40');
    expect(cleaned).not.toContain('/var/run/docker.sock');
  });
});
