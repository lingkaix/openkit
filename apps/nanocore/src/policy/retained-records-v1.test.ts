import {
  AuditEventSchema,
  buildPolicyEvaluatedRules,
  KernelAuditEventSchema,
  POLICY_EVALUATED_RULES_MAX_ENTRIES,
  PolicyEvaluatedRulesV1Schema,
} from '@openkit/protocol';
import { describe, expect, it } from 'vitest';

import {
  RestoreSourceUnreadableError,
  restoreRecord,
} from '../workspace/data-root-restore-record.js';
import {
  decodePermissionDecisionRowV1,
  NotebookAdmissionRetainedV1Schema,
  projectPermissionDecision,
  readAuditEventRowV1,
  readPermissionDecisionRowV1,
} from './retained-records-v1.js';

const decisionRow = {
  schema_version: 1,
  decision_id: 'pd_00000000-0000-7000-8000-000000000001',
  owner_scope: 'server',
  workspace_id: null,
  policy_engine_version: 'fixture:v1',
  policy_snapshot_id: 'fixture',
  subject_summary_json: '{"kind":"agent","id":"worker"}',
  action: 'tool.use',
  resource_summary_json: '{"id":"tool"}',
  context_summary_json: '{}',
  result: 'allow',
  reason_code: 'allowed',
  enforcement_point: 'tool.use',
  required_approval_kind: null,
  approval_id: null,
  audit_event_id: null,
  created_at: '2026-10-18T00:00:00.000Z',
};
const auditRow = {
  schema_version: 1,
  audit_event_id: 'aud_00000000-0000-7000-8000-000000000001',
  workspace_id: null,
  protocol_version: null,
  thread_id: null,
  turn_id: null,
  item_id: null,
  capability_call_id: null,
  permission_decision_id: decisionRow.decision_id,
  vault_grant_id: null,
  request_id: null,
  actor_json: '{"kind":"user","id":"usr_00000000-0000-7000-8000-000000000001","note":"annotation"}',
  subject_json: null,
  agent_id: null,
  launch_id: null,
  category: 'approval',
  action: 'permission.decision',
  resource: 'permission:tool.use',
  resource_revision: null,
  notebook_admission_json: null,
  outcome: 'succeeded',
  severity: 'info',
  summary: 'Allowed.',
  error_code: null,
  created_at: decisionRow.created_at,
  occurred_at: decisionRow.created_at,
};

describe('independent version-one Policy and Audit decoders', () => {
  it('reads the frozen cores and ignores descriptive additions without forwarding a storage marker', () => {
    expect(readPermissionDecisionRowV1({ ...decisionRow, annotation: 'retained' })).toMatchObject({
      decisionId: decisionRow.decision_id,
      result: 'allow',
      subjectSummary: { kind: 'agent', id: 'worker' },
    });
    const audit = readAuditEventRowV1({ ...auditRow, annotation: 'retained' });
    expect(audit.actor).toEqual({ kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' });
    expect(audit).not.toHaveProperty('schemaVersion');
    expect(audit).not.toHaveProperty('annotation');
    expect(() => readAuditEventRowV1({ ...auditRow, outcome: 'unsupported' })).toThrow();
    expect(() => readPermissionDecisionRowV1({ ...decisionRow, result: 'unsupported' })).toThrow();
  });

  it('ignores nested invocation annotations while refusing unknown required meanings', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const invocation = {
      binding: { id: 'gate', digest, note: 'annotation' },
      operation: 'mcp.call-tool',
      stage: 'decide',
      mode: 'gate',
      policyRevision: digest,
      authorizationRevision: digest,
      proposalDigest: digest,
      subject: {
        principal: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' },
        onBehalfOf: null,
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        process: null,
        credentialKind: 'local',
        responsibleHumanId: 'usr_00000000-0000-7000-8000-000000000001',
        note: 'annotation',
      },
      participant: { id: 'test', version: digest, note: 'annotation' },
      inputDigest: digest,
      outputDigest: null,
      outcome: 'error',
      startedAt: decisionRow.created_at,
      completedAt: decisionRow.created_at,
      capabilityCallId: null,
      note: 'annotation',
    };
    const read = (value: unknown) =>
      readAuditEventRowV1({ ...auditRow, policy_invocation_json: JSON.stringify(value) })
        .policyInvocation;
    expect(read(invocation)).not.toHaveProperty('note');
    expect(read(invocation)?.participant).not.toHaveProperty('note');
    expect(read(invocation)?.subject).not.toHaveProperty('note');
    expect(() => read({ ...invocation, mode: 'unknown' })).toThrow();
    expect(() => read({ ...invocation, outcome: 'unknown' })).toThrow();
    const mediation = {
      operation: invocation.operation,
      stage: invocation.stage,
      proposalDigest: digest,
      authorizationRevision: digest,
      subject: invocation.subject,
      role: 'final',
      kernel: { effect: 'allow', reason: 'granted' },
      invocations: [],
      consumedStatements: [],
      note: 'annotation',
    };
    const portable = projectPermissionDecision({ mediation }) as {
      mediation: unknown;
      enforcementPoint: string;
    };
    expect(portable.mediation).not.toHaveProperty('note');
    expect(portable.enforcementPoint).toBe('mcp.call-tool@decide');
    expect(() =>
      projectPermissionDecision({ mediation: { ...mediation, stage: 'unknown' } })
    ).toThrow();
  });

  it('derives a mediated subject and enforcement point from retained evidence and strips annotations', () => {
    const digest = `sha256:${'b'.repeat(64)}`;
    const userId = 'usr_00000000-0000-7000-8000-000000000001';
    const staleUserId = 'usr_00000000-0000-7000-8000-000000000002';
    const subject = {
      principal: { kind: 'human', id: userId },
      onBehalfOf: null,
      actor: { kind: 'user', id: userId },
      process: null,
      credentialKind: 'local',
      responsibleHumanId: userId,
      note: 'annotation',
    };
    const mediation = {
      operation: 'mcp.call-tool',
      stage: 'decide',
      proposalDigest: digest,
      authorizationRevision: digest,
      subject,
      role: 'final',
      kernel: { effect: 'allow', reason: 'granted' },
      invocations: [],
      consumedStatements: [],
      note: 'annotation',
    };
    const row = {
      ...decisionRow,
      owner_scope: 'workspace',
      workspace_id: 'ws_00000000-0000-7000-8000-000000000001',
      policy_snapshot_id: digest,
      // These stored projections contradict the mediated facts and must not be trusted.
      subject_summary_json: JSON.stringify({
        principal: { kind: 'human', id: staleUserId },
        actor: { kind: 'user', id: staleUserId },
        process: null,
        onBehalfOf: null,
        credentialKind: 'token',
        responsibleHumanId: staleUserId,
        stale: true,
      }),
      enforcement_point: 'stale.operation@commit',
      mediation_json: JSON.stringify(mediation),
    };

    const decoded = readPermissionDecisionRowV1(row);
    expect(decoded.subjectSummary).toEqual({
      principal: subject.principal,
      actor: subject.actor,
      process: null,
      onBehalfOf: null,
      credentialKind: 'local',
      responsibleHumanId: userId,
    });
    expect(decoded.subjectSummary).not.toHaveProperty('stale');
    expect(decoded.enforcementPoint).toBe('mcp.call-tool@decide');
    expect(decoded.mediation).not.toHaveProperty('note');
    expect(decoded.mediation?.subject).not.toHaveProperty('note');
    expect(() =>
      readPermissionDecisionRowV1({
        ...row,
        mediation_json: JSON.stringify({ ...mediation, stage: 'unknown' }),
      })
    ).toThrow();
  });

  it('refuses missing and unknown markers before interpreting mediated JSON', () => {
    const row = {
      ...decisionRow,
      subject_summary_json: 'not JSON',
      resource_summary_json: 'not JSON',
      context_summary_json: 'not JSON',
      mediation_json: 'not JSON',
    };
    for (const schema_version of [undefined, 0, 2]) {
      expect(() => readPermissionDecisionRowV1({ ...row, schema_version })).toThrow(
        'Unsupported retained record format.'
      );
      expect(() =>
        readAuditEventRowV1({
          ...auditRow,
          schema_version,
          actor_json: 'not JSON',
          policy_invocation_json: 'not JSON',
        })
      ).toThrow('Unsupported retained record format.');
    }
  });

  it('refuses missing and unknown markers before decoding either family JSON', () => {
    for (const schema_version of [undefined, 2]) {
      expect(() =>
        readPermissionDecisionRowV1({
          ...decisionRow,
          schema_version,
          subject_summary_json: 'not JSON',
        })
      ).toThrow('Unsupported retained record format.');
      expect(() =>
        readAuditEventRowV1({
          ...auditRow,
          schema_version,
          actor_json: 'not JSON',
        })
      ).toThrow('Unsupported retained record format.');
    }
  });

  it('keeps historical 40-hex notebook admissions readable, preserves decidedRevision, ignores additive fields, and refuses 40-hex on new writes', () => {
    const sha1Base = 'a'.repeat(40);
    const sha1Head = 'b'.repeat(40);
    const sha256Head = 'c'.repeat(64);
    const sha256Decided = 'd'.repeat(64);
    const digest = `sha256:${'e'.repeat(64)}`;
    const userActor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };

    const oldAdmission = {
      ownerScope: { kind: 'server', scopeNote: 'nested-ok' },
      requestId: '00000000-0000-7000-8000-000000000001',
      inputDigest: digest,
      baseRevision: sha1Base,
      candidateRevision: sha1Head,
      producer: { ...userActor, producerNote: 'nested-ok' },
      authority: {
        kind: 'direct',
        instructionReference: 'knowledge.notebook.update:old',
        authorityNote: 'nested-ok',
      },
      sourceReferences: [],
      futureAnnotation: 'retained-ok',
    };
    const readOld = readAuditEventRowV1({
      ...auditRow,
      category: 'knowledge',
      action: 'knowledge.notebook.admit',
      resource: `knowledge-notebook:${sha1Head}`,
      notebook_admission_json: JSON.stringify(oldAdmission),
    });
    expect(readOld.notebookAdmission).toEqual({
      ownerScope: { kind: 'server' },
      requestId: oldAdmission.requestId,
      inputDigest: digest,
      baseRevision: sha1Base,
      candidateRevision: sha1Head,
      producer: userActor,
      authority: { kind: 'direct', instructionReference: 'knowledge.notebook.update:old' },
      sourceReferences: [],
    });
    // Public Audit read contract keeps historical 40-hex rows readable and strips nested unknown fields.
    const parsedPublicOld = AuditEventSchema.parse(readOld);
    expect(parsedPublicOld.notebookAdmission?.candidateRevision).toBe(sha1Head);
    expect(parsedPublicOld.notebookAdmission?.ownerScope).not.toHaveProperty('scopeNote');
    expect(parsedPublicOld.notebookAdmission?.producer).not.toHaveProperty('producerNote');
    expect(parsedPublicOld.notebookAdmission?.authority).not.toHaveProperty('authorityNote');
    // Strict kernel write contract still refuses writing 40-hex revisions.
    expect(KernelAuditEventSchema.safeParse(readOld).success).toBe(false);

    // Non-40/64-hex revisions fail closed at the retained storage boundary (never reaching HTTP 500).
    for (const badField of [
      { baseRevision: 'corrupt-non-hex' },
      { candidateRevision: 'corrupt-non-hex' },
      { candidateRevision: 'a'.repeat(41) },
      { decidedRevision: 'not-hex-at-all' },
    ]) {
      const corrupt = { ...oldAdmission, ...badField };
      expect(NotebookAdmissionRetainedV1Schema.safeParse(corrupt).success).toBe(false);
      expect(() =>
        readAuditEventRowV1({
          ...auditRow,
          category: 'knowledge',
          action: 'knowledge.notebook.admit',
          resource: `knowledge-notebook:${sha1Head}`,
          notebook_admission_json: JSON.stringify(corrupt),
        })
      ).toThrow();
    }

    // Rebased 64-hex admission preserves decidedRevision and authority.versionNumber while stripping unknown fields.
    const rebased = NotebookAdmissionRetainedV1Schema.parse({
      ownerScope: { kind: 'server', extraScope: 1 },
      requestId: '00000000-0000-7000-8000-000000000002',
      inputDigest: digest,
      baseRevision: sha256Head,
      candidateRevision: sha256Head,
      decidedRevision: sha256Decided,
      producer: { ...userActor, extraProducer: 2 },
      authority: {
        kind: 'proposal',
        proposalId: `kp_${'1'.repeat(64)}`,
        versionNumber: 2,
        extraAuthority: 3,
      },
      sourceReferences: [],
      additiveField: true,
    });
    expect(rebased.decidedRevision).toBe(sha256Decided);
    expect(rebased.ownerScope).toEqual({ kind: 'server' });
    expect(rebased.producer).toEqual(userActor);
    expect(rebased.authority).toEqual({
      kind: 'proposal',
      proposalId: `kp_${'1'.repeat(64)}`,
      versionNumber: 2,
    });
    expect(rebased).not.toHaveProperty('additiveField');
  });

  it('decodes evaluated_rules_json across null, empty, populated, and truncated states and fails closed on damaged values', () => {
    const digestA = `sha256:${'1'.repeat(64)}`;
    const digestB = `sha256:${'2'.repeat(64)}`;

    // Older row (NULL) -> evaluatedRules omitted ("not recorded").
    const legacy = readPermissionDecisionRowV1({ ...decisionRow, evaluated_rules_json: null });
    expect(legacy.evaluatedRules).toBeUndefined();
    expect('evaluatedRules' in legacy).toBe(false);

    // Recorded empty list -> distinct from NULL.
    const empty = readPermissionDecisionRowV1({
      ...decisionRow,
      evaluated_rules_json: JSON.stringify({ schemaVersion: 1, entries: [], truncated: false }),
    });
    expect(empty.evaluatedRules).toEqual({ schemaVersion: 1, entries: [], truncated: false });

    // Equal statementId across server and workspace documents is valid; additive fields strip.
    const populated = readPermissionDecisionRowV1({
      ...decisionRow,
      evaluated_rules_json: JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            document: 'server',
            statementId: 'shared-rule',
            digest: digestA,
            role: 'decided',
            note: 'strip-me',
          },
          {
            document: 'workspace',
            statementId: 'shared-rule',
            digest: digestB,
            role: 'matched',
          },
        ],
        truncated: false,
        extraTop: true,
      }),
    });
    expect(populated.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        { document: 'server', statementId: 'shared-rule', digest: digestA, role: 'decided' },
        { document: 'workspace', statementId: 'shared-rule', digest: digestB, role: 'matched' },
      ],
      truncated: false,
    });

    // Strict write schema rejects additive fields; 64 entries with truncated: true is valid.
    const sixtyFour = Array.from({ length: POLICY_EVALUATED_RULES_MAX_ENTRIES }, (_, index) => ({
      document: 'server' as const,
      statementId: `rule-${String(index).padStart(2, '0')}`,
      digest: digestA,
      role: 'decided' as const,
    }));
    const validTruncated = { schemaVersion: 1, entries: sixtyFour, truncated: true };
    expect(PolicyEvaluatedRulesV1Schema.parse(validTruncated)).toEqual(validTruncated);
    expect(
      readPermissionDecisionRowV1({
        ...decisionRow,
        evaluated_rules_json: JSON.stringify(validTruncated),
      }).evaluatedRules
    ).toEqual(validTruncated);

    // Damaged values fail closed and are never coerced to undefined.
    const badPayloads = [
      'not json',
      JSON.stringify({ schemaVersion: 2, entries: [], truncated: false }),
      JSON.stringify({ schemaVersion: 1, entries: [], truncated: true }),
      JSON.stringify({ schemaVersion: 1, entries: sixtyFour.slice(0, 63), truncated: true }),
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          ...sixtyFour,
          { document: 'server', statementId: 'rule-64', digest: digestA, role: 'matched' },
        ],
        truncated: true,
      }),
      JSON.stringify({
        schemaVersion: 1,
        entries: [{ document: 'global', statementId: 'r1', digest: digestA, role: 'decided' }],
        truncated: false,
      }),
      JSON.stringify({
        schemaVersion: 1,
        entries: [{ document: 'server', statementId: 'r1', digest: digestA, role: 'consumed' }],
        truncated: false,
      }),
      JSON.stringify({
        schemaVersion: 1,
        entries: [{ document: 'server', statementId: 'r1', digest: 'bad', role: 'decided' }],
        truncated: false,
      }),
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          { document: 'server', statementId: 'dup', digest: digestA, role: 'decided' },
          { document: 'server', statementId: 'dup', digest: digestA, role: 'matched' },
        ],
        truncated: false,
      }),
    ];
    for (const bad of badPayloads) {
      expect(() =>
        readPermissionDecisionRowV1({ ...decisionRow, evaluated_rules_json: bad })
      ).toThrow();
    }

    // Builder promotes decided over matched, keeps deciding rules first, and bounds to 64.
    const mixed = [
      ...Array.from({ length: 60 }, (_, index) => ({
        document: 'workspace' as const,
        statementId: `matched-${String(index).padStart(2, '0')}`,
        digest: digestB,
        role: 'matched' as const,
      })),
      ...Array.from({ length: 10 }, (_, index) => ({
        document: 'server' as const,
        statementId: `decided-${String(index).padStart(2, '0')}`,
        digest: digestA,
        role: 'decided' as const,
      })),
      {
        document: 'server' as const,
        statementId: 'decided-00',
        digest: digestA,
        role: 'matched' as const,
      },
    ];
    const built = buildPolicyEvaluatedRules(mixed);
    expect(built.truncated).toBe(true);
    expect(built.entries).toHaveLength(POLICY_EVALUATED_RULES_MAX_ENTRIES);
    expect(built.entries.slice(0, 10).every((entry) => entry.role === 'decided')).toBe(true);
    expect(built.entries[0]?.statementId).toBe('decided-00');
    expect(() =>
      buildPolicyEvaluatedRules([
        { document: 'server', statementId: 'r1', digest: digestA, role: 'decided' },
        { document: 'server', statementId: 'r1', digest: digestB, role: 'matched' },
      ])
    ).toThrow();
  });

  it('routes evaluated_rules_json decoding through the injected restore record decoder', () => {
    const fields = restoreRecord('Server Policy decision', 1);
    expect(() =>
      decodePermissionDecisionRowV1({ ...decisionRow, evaluated_rules_json: '{bad json' }, fields)
    ).toThrow(RestoreSourceUnreadableError);
    expect(() =>
      decodePermissionDecisionRowV1(
        { ...decisionRow, evaluated_rules_json: JSON.stringify({ schemaVersion: 1, entries: [] }) },
        fields
      )
    ).toThrow(RestoreSourceUnreadableError);
  });
});
