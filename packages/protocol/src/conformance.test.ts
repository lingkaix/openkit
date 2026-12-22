import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import {
  ActorRefSchema,
  ApiErrorSchema,
  ApprovalRequestSchema,
  ArtifactSchema,
  AuditEventSchema,
  allocateEntityId,
  CapabilityCallSchema,
  ItemDeltaEventSchema,
  ItemSchema,
  KnowledgeNotebookPageSchema,
  PROTOCOL_VERSION,
  SseEventEnvelopeSchema,
  SupplyPublicationEvidenceV1Schema,
  ThreadSchema,
  TurnSchema,
  UsageRecordSchema,
  WorkspaceRecordSchema,
} from './index.js';

const FIXTURES_DIR = new URL('../conformance/', import.meta.url);

const cases = [
  { name: 'actor-ref', schema: ActorRefSchema },
  { name: 'workspace', schema: WorkspaceRecordSchema },
  { name: 'thread', schema: ThreadSchema },
  { name: 'turn', schema: TurnSchema },
  { name: 'item', schema: ItemSchema },
  { name: 'artifact', schema: ArtifactSchema },
  { name: 'approval-request', schema: ApprovalRequestSchema },
  { name: 'capability-call', schema: CapabilityCallSchema },
  { name: 'usage-record', schema: UsageRecordSchema },
  { name: 'audit-event', schema: AuditEventSchema },
  { name: 'knowledge-notebook-page', schema: KnowledgeNotebookPageSchema },
  { name: 'event-envelope', schema: SseEventEnvelopeSchema },
  { name: 'system-event-envelope', schema: SseEventEnvelopeSchema },
  { name: 'api-error', schema: ApiErrorSchema },
] as const;

const validItemDeltaCases = [
  'valid-item-delta-indexed-text',
  'valid-item-delta-request-started',
] as const;

const invalidItemDeltaCases = [
  'invalid-item-delta-missing-part-id',
  'invalid-item-delta-missing-request-ref-id',
  'invalid-item-delta-matrix',
] as const;

describe('conformance fixtures round-trip via @openkit/protocol schemas', () => {
  for (const { name, schema } of cases) {
    it(`${name}.json parses and JSON-round-trips`, () => {
      const raw = JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES_DIR), 'utf8'));
      expect(raw.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(raw.schema).toBe(name);

      const parsed = schema.parse(raw.data);

      expect(JSON.parse(JSON.stringify(parsed))).toEqual(raw.data);
    });
  }
});

describe('audit event actor attribution', () => {
  const auditEvent = {
    id: 'aud_00000000-0000-7afe-8fe3-939a560f98cf',
    action: 'workspace.member.add',
    outcome: 'succeeded',
    summary: 'Workspace member added.',
  } as const;

  it('accepts strict nullable actor and subject references', () => {
    const actor = { kind: 'user', id: 'usr_00000000-0000-7011-88df-c2b1e8466b6f' } as const;
    const subject = {
      kind: 'automation',
      id: 'auto_00000000-0000-7af9-8497-e7a8bda470e0',
      responsibleUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
    } as const;

    expect(AuditEventSchema.parse({ ...auditEvent, actor, subject })).toMatchObject({
      actor,
      subject,
    });
    expect(AuditEventSchema.parse(auditEvent)).toMatchObject({ actor: null, subject: null });
  });

  it('retains only non-secret authentication method and credential record identity', () => {
    const authentication = {
      credentialKind: 'token',
      credentialId: 'tok_00000000-0000-7000-8000-000000000001',
    };
    expect(AuditEventSchema.parse({ ...auditEvent, authentication })).toMatchObject({
      authentication,
    });
    expect(
      AuditEventSchema.parse({
        ...auditEvent,
        authentication: { credentialKind: 'session', credentialId: null },
      }).authentication
    ).toEqual({ credentialKind: 'session', credentialId: null });
    expect(
      AuditEventSchema.parse({
        ...auditEvent,
        authentication: {
          credentialKind: 'session',
          credentialId: 'auth_00000000-0000-7000-8000-000000000001',
        },
      }).authentication
    ).toEqual({
      credentialKind: 'session',
      credentialId: 'auth_00000000-0000-7000-8000-000000000001',
    });
    for (const invalid of [
      { ...authentication, token: 'secret-sentinel' },
      { ...authentication, channel: 'http' },
      { ...authentication, credentialId: 'sha256:secret-hash' },
      { ...authentication, credentialKind: 'unrecognized' },
    ]) {
      expect(AuditEventSchema.safeParse({ ...auditEvent, authentication: invalid }).success).toBe(
        false
      );
    }
  });

  it('accepts only nullable positive resource revisions', () => {
    expect(AuditEventSchema.parse({ ...auditEvent, resourceRevision: 2 }).resourceRevision).toBe(2);
    expect(AuditEventSchema.parse(auditEvent).resourceRevision).toBeNull();
    expect(AuditEventSchema.safeParse({ ...auditEvent, resourceRevision: 0 }).success).toBe(false);
    expect(AuditEventSchema.safeParse({ ...auditEvent, resourceRevision: 1.5 }).success).toBe(
      false
    );
  });

  it('rejects legacy, malformed, and secret-bearing attribution fields', () => {
    expect(
      AuditEventSchema.safeParse({
        ...auditEvent,
        actorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      }).success
    ).toBe(false);
    expect(
      AuditEventSchema.safeParse({
        ...auditEvent,
        actor: { kind: 'automation', id: 'auto_00000000-0000-7af9-8497-e7a8bda470e0' },
      }).success
    ).toBe(false);
    expect(
      AuditEventSchema.safeParse({
        ...auditEvent,
        credential: { token: 'secret' },
        channel: { authorization: 'Bearer secret' },
      }).success
    ).toBe(false);
  });

  it('accepts full catalog IDs above 128 characters in SupplyPublicationEvidenceV1Schema and rejects malformed target IDs', () => {
    const base = {
      version: 1 as const,
      scope: { kind: 'workspace' as const, workspaceId: allocateEntityId('ws') },
      admissionAuditEventId: allocateEntityId('aud'),
      commandInputDigest: `sha256:${'a'.repeat(64)}`,
      baseRevision: 0,
      publishedRevision: 1,
    };
    const digest = `sha256:${'b'.repeat(64)}`;
    for (const len of [128, 129, 255, 300]) {
      const targetId = `s${'x'.repeat(len - 1)}`;
      expect(
        SupplyPublicationEvidenceV1Schema.safeParse({
          ...base,
          targets: [
            {
              targetKind: 'skill',
              targetId,
              previousCompletionAuditEventId: null,
              postPublicationDigest: digest,
            },
          ],
        }).success
      ).toBe(true);
    }
    expect(
      SupplyPublicationEvidenceV1Schema.safeParse({
        ...base,
        targets: [
          {
            targetKind: 'skill-candidate',
            targetId: allocateEntityId('cand'),
            previousCompletionAuditEventId: null,
            postPublicationDigest: digest,
          },
        ],
      }).success
    ).toBe(true);
    expect(
      SupplyPublicationEvidenceV1Schema.safeParse({
        ...base,
        targets: [
          {
            targetKind: 'skill',
            targetId: 'Invalid_Skill_ID',
            previousCompletionAuditEventId: null,
            postPublicationDigest: digest,
          },
        ],
      }).success
    ).toBe(false);
    expect(
      SupplyPublicationEvidenceV1Schema.safeParse({
        ...base,
        targets: [
          {
            targetKind: 'skill-candidate',
            targetId: 'not-a-candidate-id',
            previousCompletionAuditEventId: null,
            postPublicationDigest: digest,
          },
        ],
      }).success
    ).toBe(false);
  });
});

describe('item delta conformance fixtures', () => {
  for (const name of validItemDeltaCases) {
    it(`${name}.json parses`, () => {
      const raw = JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES_DIR), 'utf8'));
      expect(raw.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(raw.schema).toBe('item-delta');

      expect(() => ItemDeltaEventSchema.parse(raw.data)).not.toThrow();
    });
  }

  for (const name of invalidItemDeltaCases) {
    it(`${name}.json is rejected`, () => {
      const raw = JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES_DIR), 'utf8'));
      expect(raw.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(raw.schema).toBe('item-delta');

      expect(() => ItemDeltaEventSchema.parse(raw.data)).toThrow();
    });
  }
});
