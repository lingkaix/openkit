import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import {
  describeWorkerEnvironmentMaintenanceGrant,
  evaluateOperationsAgentOperation,
  evaluateOperationsAgentStart,
  OPERATIONS_AGENT_OPERATIONS,
  type OperationsAgentOperation,
} from './operations-agent-policy.js';

const ADMIN_ID = 'usr_00000000-0000-7000-8000-000000000001';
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
  it('refuses starting when agentOperations is absent (pre-upgrade or mechanical-only statement)', () => {
    const document = doc(maintenanceStatement());
    expect(evaluateOperationsAgentStart(document, AGENT_ID, NOW, () => true)).toEqual({
      effect: 'deny',
      reason: 'no_permission',
    });
    for (const op of OPERATIONS_AGENT_OPERATIONS) {
      expect(evaluateOperationsAgentOperation(document, AGENT_ID, op, NOW, () => true)).toEqual({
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
    const started = evaluateOperationsAgentStart(document, AGENT_ID, NOW, () => true);
    expect(started).toMatchObject({
      effect: 'allow',
      responsibleUserId: ADMIN_ID,
      statementId: statement.id,
      statementDigest: policyDigest(statement),
    });

    for (const allowed of ['status', 'image-diff', 'failed-step'] as const) {
      expect(
        evaluateOperationsAgentOperation(document, AGENT_ID, allowed, NOW, () => true).effect
      ).toBe('allow');
    }
    for (const omitted of ['server-knowledge', 'propose-server-knowledge-finding'] as const) {
      expect(
        evaluateOperationsAgentOperation(document, AGENT_ID, omitted, NOW, () => true)
      ).toEqual({
        effect: 'deny',
        reason: 'operation_not_granted',
      });
    }
    expect(evaluateOperationsAgentStart(document, OTHER_AGENT_ID, NOW, () => true).effect).toBe(
      'deny'
    );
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
    ).toEqual({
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
  });

  it('denies on statement expiry, inactive/demoted author, or unknown/duplicate/empty agentOperations', () => {
    const expired = doc(
      maintenanceStatement({
        agentOperations: ['status', 'image-diff', 'failed-step'],
        notAfter: '2026-12-26T11:59:59.000Z',
      })
    );
    expect(evaluateOperationsAgentStart(expired, AGENT_ID, NOW, () => true)).toEqual({
      effect: 'deny',
      reason: 'permission_expired',
    });

    const valid = doc(
      maintenanceStatement({ agentOperations: ['status', 'image-diff', 'failed-step'] })
    );
    expect(evaluateOperationsAgentStart(valid, AGENT_ID, NOW, () => false)).toEqual({
      effect: 'deny',
      reason: 'permission_author_inactive',
    });

    for (const bad of [[], ['status', 'status'], ['status', 'image-diff', 'unknown-op']]) {
      const malformed = doc(maintenanceStatement({ agentOperations: bad }));
      expect(evaluateOperationsAgentStart(malformed, AGENT_ID, NOW, () => true).effect).toBe(
        'deny'
      );
    }
  });

  it('enforces prohibitions and quarantine over an active allow statement', () => {
    const allow = maintenanceStatement({
      agentOperations: [...OPERATIONS_AGENT_OPERATIONS],
    });
    const knowledgeReadProhibition: PolicyDocumentV1['statements'][number] = {
      id: 'deny-server-knowledge-read',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: ADMIN_ID },
      authority: { kind: 'human', userId: ADMIN_ID },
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
    const withReadDeny = doc(allow, knowledgeReadProhibition);
    expect(
      evaluateOperationsAgentOperation(withReadDeny, AGENT_ID, 'status', NOW, () => true).effect
    ).toBe('allow');
    expect(
      evaluateOperationsAgentOperation(withReadDeny, AGENT_ID, 'server-knowledge', NOW, () => true)
        .effect
    ).toBe('deny');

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
    expect(evaluateOperationsAgentStart(withQuarantine, AGENT_ID, NOW, () => true).effect).toBe(
      'deny'
    );

    const groupProhibition: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'paused-ops-admins', members: [ADMIN_ID] }],
      statements: [
        allow,
        {
          id: 'deny-group-maintenance',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000002' },
          authority: { kind: 'human', userId: 'usr_00000000-0000-7000-8000-000000000002' },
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
        },
      ],
    };
    expect(evaluateOperationsAgentStart(groupProhibition, AGENT_ID, NOW, () => true).effect).toBe(
      'deny'
    );
  });
});
