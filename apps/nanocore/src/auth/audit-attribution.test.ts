import {
  type ActorRef,
  AuditEventSchema,
  DELEGATED_BY_MAX_ENTRIES,
  DelegatedBySchema,
  TurnSchema,
} from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { OperationError } from '../operation-error.js';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  auditAuthenticationFromActor,
  DELEGATION_DEPTH_EXCEEDED,
  resolveDelegatedBy,
} from './audit-attribution.js';

describe('Audit authentication attribution', () => {
  it('records the presented or derived credential identity without inventing a session id', () => {
    const userId = testEntityId('usr', 'audit-operator');
    const tokenId = testEntityId('tok', 'audit-presented');
    const sessionId = testEntityId('auth', 'audit-session');
    expect(
      auditAuthenticationFromActor({ userId, kind: 'session', sessionId, adminTokenId: tokenId })
    ).toEqual({ credentialKind: 'session', credentialId: sessionId });
    expect(auditAuthenticationFromActor({ userId, kind: 'local' })).toEqual({
      credentialKind: 'local',
      credentialId: null,
    });
    expect(auditAuthenticationFromActor({ userId, kind: 'session' })).toEqual({
      credentialKind: 'session',
      credentialId: null,
    });
    expect(
      auditAuthenticationFromActor({ userId, kind: 'session', adminTokenId: tokenId })
    ).toEqual({ credentialKind: 'session', credentialId: tokenId });
    expect(
      auditAuthenticationFromActor({ userId, kind: 'token', tokenId, tokenScope: 'server-admin' })
    ).toEqual({ credentialKind: 'token', credentialId: tokenId });
  });
});

describe('Audit delegation chain attribution', () => {
  const userId = testEntityId('usr', 'delegation-person');
  const otherUserId = testEntityId('usr', 'delegation-other');
  const automationId = testEntityId('auto', 'delegation-schedule');
  const userActor: ActorRef = { kind: 'user', id: userId };
  const integrationActor: ActorRef = {
    kind: 'integration',
    id: 'desktop-agent',
    responsibleUserId: userId,
  };
  const workerActor: ActorRef = {
    kind: 'agent',
    id: 'agent-x',
    responsibleUserId: userId,
  };
  const systemActor: ActorRef = { kind: 'system', id: 'core', responsibleUserId: null };

  it('builds delegatedBy for direct non-User actors and omits it for Users and Core actors', () => {
    expect(resolveDelegatedBy({ kind: 'direct', actor: userActor })).toBeUndefined();
    expect(resolveDelegatedBy({ kind: 'direct', actor: systemActor })).toBeUndefined();
    expect(resolveDelegatedBy({ kind: 'direct', actor: integrationActor })).toEqual([userActor]);
    expect(
      resolveDelegatedBy({
        kind: 'direct',
        actor: { kind: 'automation', id: automationId, responsibleUserId: userId },
      })
    ).toEqual([userActor]);
  });

  it('prepends the proved hand-over actor, allows the same agent twice, and leaves missing pre-update links absent', () => {
    // Person -> Worker
    expect(
      resolveDelegatedBy({
        kind: 'handover',
        actor: workerActor,
        previousActor: userActor,
        previousDelegatedBy: undefined,
      })
    ).toEqual([userActor]);

    // Integration -> Worker
    expect(
      resolveDelegatedBy({
        kind: 'handover',
        actor: workerActor,
        previousActor: integrationActor,
        previousDelegatedBy: [userActor],
      })
    ).toEqual([integrationActor, userActor]);

    // Same configured agent X -> agent X
    expect(
      resolveDelegatedBy({
        kind: 'handover',
        actor: workerActor,
        previousActor: workerActor,
        previousDelegatedBy: [userActor],
      })
    ).toEqual([workerActor, userActor]);

    // Missing pre-update link on a non-User triggerActor never guesses and never fails
    expect(
      resolveDelegatedBy({
        kind: 'handover',
        actor: workerActor,
        previousActor: integrationActor,
        previousDelegatedBy: undefined,
      })
    ).toBeUndefined();
  });

  it('refuses contradictions and enforces the 8-entry hand-over limit', () => {
    expect(() =>
      resolveDelegatedBy({
        kind: 'handover',
        actor: workerActor,
        previousActor: { kind: 'user', id: otherUserId },
        previousDelegatedBy: undefined,
      })
    ).toThrow(OperationError);

    expect(() =>
      resolveDelegatedBy({
        kind: 'handover',
        actor: userActor,
        previousActor: integrationActor,
        previousDelegatedBy: [userActor],
      })
    ).toThrow(OperationError);

    // 7 previous entries -> 8 entries allowed
    const seven: ActorRef[] = [
      ...Array.from({ length: DELEGATED_BY_MAX_ENTRIES - 2 }, (_, idx) => ({
        kind: 'agent' as const,
        id: `hop-${idx}`,
        responsibleUserId: userId,
      })),
      userActor,
    ];
    const eight = resolveDelegatedBy({
      kind: 'handover',
      actor: workerActor,
      previousActor: workerActor,
      previousDelegatedBy: seven,
    });
    expect(eight).toHaveLength(DELEGATED_BY_MAX_ENTRIES);

    // 8 previous entries -> 9th entry refused with DELEGATION_DEPTH_EXCEEDED
    try {
      resolveDelegatedBy({
        kind: 'handover',
        actor: workerActor,
        previousActor: workerActor,
        previousDelegatedBy: eight,
      });
      expect.unreachable('Expected hand-over depth refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(OperationError);
      expect((error as OperationError).code).toBe(DELEGATION_DEPTH_EXCEEDED.code);
      expect((error as OperationError).status).toBe(DELEGATION_DEPTH_EXCEEDED.status);
    }
  });

  it('validates AuditEvent, Turn, and retained audit_events rows fail-closed on damaged delegatedBy', () => {
    expect(DelegatedBySchema.safeParse([]).success).toBe(false);
    expect(DelegatedBySchema.safeParse([integrationActor]).success).toBe(false);
    expect(DelegatedBySchema.safeParse([userActor, userActor]).success).toBe(false);
    expect(
      DelegatedBySchema.safeParse([
        { kind: 'integration', id: 'other', responsibleUserId: otherUserId },
        userActor,
      ]).success
    ).toBe(false);

    const baseAudit = {
      id: testEntityId('aud', 'schema-test'),
      category: 'command' as const,
      action: 'task.start',
      outcome: 'succeeded' as const,
      summary: 'Test event',
      actor: workerActor,
      delegatedBy: [workerActor, userActor],
    };
    expect(AuditEventSchema.safeParse(baseAudit).success).toBe(true);
    expect(AuditEventSchema.safeParse({ ...baseAudit, actor: userActor }).success).toBe(false);
    expect(AuditEventSchema.safeParse({ ...baseAudit, actor: null }).success).toBe(false);

    const baseTurn = {
      id: testEntityId('tu', 'schema-turn'),
      owner: { kind: 'workspace' as const, workspaceId: testEntityId('ws', 'schema-ws') },
      threadId: testEntityId('th', 'schema-th'),
      triggerActor: workerActor,
      delegatedBy: [userActor],
      items: [],
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
      status: 'pending' as const,
    };
    expect(TurnSchema.safeParse(baseTurn).success).toBe(true);
    expect(TurnSchema.safeParse({ ...baseTurn, triggerActor: userActor }).success).toBe(false);

    const baseRow = {
      audit_event_id: baseAudit.id,
      workspace_id: null,
      thread_id: null,
      turn_id: null,
      item_id: null,
      capability_call_id: null,
      permission_decision_id: null,
      vault_grant_id: null,
      request_id: null,
      agent_id: null,
      launch_id: null,
      category: 'command',
      action: 'task.start',
      resource: 'thread:th_1',
      resource_revision: null,
      outcome: 'succeeded',
      severity: 'info',
      error_code: null,
      summary: 'Retained event',
      actor_json: JSON.stringify(workerActor),
      delegated_by_json: null,
      authentication_json: null,
      policy_invocation_json: null,
      policy_write_outcome_json: null,
      notebook_admission_json: null,
      kernel_evidence_json: null,
      supply_publication_json: null,
      schema_version: 1,
      occurred_at: '2026-12-25T12:00:00.000Z',
      created_at: '2026-12-25T12:00:00.000Z',
    };
    const legacy = readAuditEventRowV1(baseRow);
    expect(legacy.delegatedBy).toBeUndefined();

    const populated = readAuditEventRowV1({
      ...baseRow,
      delegated_by_json: JSON.stringify([integrationActor, userActor]),
    });
    expect(populated.delegatedBy).toEqual([integrationActor, userActor]);

    // Damaged delegated_by_json must throw and never be silently dropped.
    expect(() => readAuditEventRowV1({ ...baseRow, delegated_by_json: '{bad-json' })).toThrow();
    expect(() => readAuditEventRowV1({ ...baseRow, delegated_by_json: '[]' })).toThrow();
    expect(() =>
      readAuditEventRowV1({
        ...baseRow,
        actor_json: JSON.stringify(userActor),
        delegated_by_json: JSON.stringify([userActor]),
      })
    ).toThrow();
  });
});
