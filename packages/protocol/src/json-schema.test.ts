import { readFileSync } from 'node:fs';

import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import { AuditEventSchema, CapabilityCallSchema, PROTOCOL_VERSION } from './index.js';

const eventSchemaUrl = new URL('../generated/json-schema/event.schema.json', import.meta.url);
const actorRefSchemaUrl = new URL(
  '../generated/json-schema/actor-ref.schema.json',
  import.meta.url
);
const auditEventSchemaUrl = new URL(
  '../generated/json-schema/audit-event.schema.json',
  import.meta.url
);
const capabilityCallSchemaUrl = new URL(
  '../generated/json-schema/capability-call.schema.json',
  import.meta.url
);
const stopReasonSchemaUrl = new URL(
  '../generated/json-schema/stop-reason.schema.json',
  import.meta.url
);
const turnSchemaUrl = new URL('../generated/json-schema/turn.schema.json', import.meta.url);

/**
 * Loads one checked-in generated JSON Schema for parity tests.
 */
function loadJsonSchema(schemaUrl: URL): unknown {
  return JSON.parse(readFileSync(schemaUrl, 'utf8'));
}

/**
 * Builds a draft 2020-12 JSON Schema validator for generated protocol artifacts.
 */
function createValidator(schemaUrl: URL) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat('uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
  return ajv.compile(loadJsonSchema(schemaUrl));
}

const validateEvent = createValidator(eventSchemaUrl);

/**
 * Builds a valid terminal turn-completed event envelope for schema parity assertions.
 */
function createTurnCompletedEnvelope(stopReason: string = 'completed') {
  return {
    protocolVersion: PROTOCOL_VERSION,
    event: 'turn.completed',
    sequence: 3,
    requestId: '0190f4c8-0000-7000-8000-000000000132',
    timestamp: '2026-05-27T00:00:02Z',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId: 'th_00000000-0000-7000-8000-000000000001',
    turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
    data: {
      type: 'turn-completed',
      stopReason,
      turn: {
        id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
        items: [],
        status: 'completed',
        error: null,
        configVersion: null,
        startedAt: '2026-05-27T00:00:00Z',
        completedAt: '2026-05-27T00:00:02Z',
        durationMs: 2000,
      },
    },
  };
}

describe('generated JSON Schema event parity', () => {
  it('generates a standalone closed ActorRef JSON Schema artifact', () => {
    const validate = createValidator(actorRefSchemaUrl);
    const actor = { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' };

    expect(validate(actor)).toBe(true);
    expect(validate({ ...actor, responsibleUserId: actor.id })).toBe(false);
    expect(
      validate({
        kind: 'automation',
        id: 'auto_00000000-0000-78f1-8515-ecaa54916cbe',
        responsibleUserId: actor.id,
      })
    ).toBe(true);
    expect(validate({ ...actor, displayName: 'Demo User' })).toBe(false);
  });

  it('keeps AuditEvent actor attribution closed and secret-free', () => {
    const validate = createValidator(auditEventSchemaUrl);
    const auditEvent = AuditEventSchema.parse({
      id: 'aud_00000000-0000-7afe-8fe3-939a560f98cf',
      actor: { kind: 'user', id: 'usr_00000000-0000-7011-88df-c2b1e8466b6f' },
      subject: {
        kind: 'automation',
        id: 'auto_00000000-0000-7af9-8497-e7a8bda470e0',
        responsibleUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      },
      action: 'workspace.member.add',
      outcome: 'succeeded',
      summary: 'Workspace member added.',
    });

    expect(validate(auditEvent)).toBe(true);
    const authentication = {
      credentialKind: 'token',
      credentialId: 'tok_00000000-0000-7000-8000-000000000001',
    };
    expect(validate({ ...auditEvent, authentication })).toBe(true);
    expect(
      validate({ ...auditEvent, authentication: { ...authentication, channel: 'http' } })
    ).toBe(false);
    expect(
      validate({ ...auditEvent, authentication: { ...authentication, token: 'secret-sentinel' } })
    ).toBe(false);
    expect(
      validate({
        ...auditEvent,
        authentication: { ...authentication, credentialId: 'sha256:secret' },
      })
    ).toBe(false);
    expect(validate({ ...auditEvent, resourceRevision: 2 })).toBe(true);
    expect(validate({ ...auditEvent, resourceRevision: 0 })).toBe(false);
    expect(validate({ ...auditEvent, actorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f' })).toBe(
      false
    );
    expect(
      validate({
        ...auditEvent,
        actor: { kind: 'automation', id: 'auto_00000000-0000-7af9-8497-e7a8bda470e0' },
      })
    ).toBe(false);
    expect(
      validate({
        ...auditEvent,
        credential: { token: 'secret' },
        channel: { authorization: 'Bearer secret' },
      })
    ).toBe(false);
  });

  it('accepts valid item delta matrix combinations', () => {
    const validate = validateEvent;
    const envelope = {
      protocolVersion: PROTOCOL_VERSION,
      event: 'item.delta',
      sequence: 1,
      requestId: '0190f4c8-0000-7000-8000-000000000130',
      timestamp: '2026-05-27T00:00:00Z',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      data: {
        type: 'item-delta',
        itemId: 'it_00000000-0000-78de-a2fa-49aad7f27c08',
        itemType: 'assistant-message',
        deltaKind: 'text-delta',
        delta: 'hello',
      },
    };

    expect(validate(envelope)).toBe(true);
  });

  it('rejects invalid item delta matrix combinations', () => {
    const validate = validateEvent;
    const envelope = {
      protocolVersion: PROTOCOL_VERSION,
      event: 'item.delta',
      sequence: 1,
      requestId: '0190f4c8-0000-7000-8000-000000000131',
      timestamp: '2026-05-27T00:00:00Z',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      data: {
        type: 'item-delta',
        itemId: 'it_00000000-0000-7f8f-b32e-caed70ed31c3',
        itemType: 'artifact-reference',
        deltaKind: 'text-delta',
        delta: 'Artifact references cannot stream text deltas.',
      },
    };

    expect(validate(envelope)).toBe(false);
  });

  it('rejects the removed awaiting_human turn status', () => {
    const validate = createValidator(turnSchemaUrl);
    const baseTurn = {
      id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      items: [],
      error: null,
      configVersion: null,
      startedAt: '2026-05-27T00:00:00Z',
      completedAt: null,
      durationMs: null,
    };
    const { triggerActor: _triggerActor, ...turnWithoutTriggerActor } = baseTurn;

    expect(validate({ ...turnWithoutTriggerActor, status: 'running' })).toBe(false);
    expect(validate({ ...baseTurn, status: 'running' })).toBe(true);
    expect(validate({ ...baseTurn, status: 'awaiting_human' })).toBe(false);
    expect(validate({ ...baseTurn, status: 'awaiting_approval' })).toBe(false);
  });

  it('accepts terminal turn completion records with stop reasons', () => {
    const validate = validateEvent;

    expect(validate(createTurnCompletedEnvelope('completed'))).toBe(true);
    expect(validate(createTurnCompletedEnvelope('ask_user'))).toBe(false);
    expect(validate(createTurnCompletedEnvelope('budget_exhausted'))).toBe(true);
  });

  it('rejects terminal turn completion records with missing or invalid stop reasons', () => {
    const validate = validateEvent;
    const missingStopReasonEnvelope = createTurnCompletedEnvelope();
    delete (missingStopReasonEnvelope.data as { stopReason?: string }).stopReason;

    expect(validate(missingStopReasonEnvelope)).toBe(false);
    expect(validate(createTurnCompletedEnvelope('unknown'))).toBe(false);
  });

  it('generates a standalone StopReason JSON Schema artifact', () => {
    const validate = createValidator(stopReasonSchemaUrl);

    expect(validate('completed')).toBe(true);
    expect(validate('error')).toBe(true);
    expect(validate('aborted')).toBe(true);
    expect(validate('length')).toBe(true);
    expect(validate('ask_user')).toBe(false);
    expect(validate('budget_exhausted')).toBe(true);
    expect(validate('unknown')).toBe(false);
  });

  it('preserves representable CapabilityCall timestamp lifecycle constraints', () => {
    const validate = createValidator(capabilityCallSchemaUrl);
    const terminal = CapabilityCallSchema.parse({
      agentSessionId: null,
      capabilityId: 'llm.responses',
      completedAt: '2026-07-05T00:00:02.000Z',
      errorCode: null,
      id: 'cap_00000000-0000-7b43-b8ca-b360c4c6c4f4',
      startedAt: '2026-07-05T00:00:01.000Z',
      status: 'succeeded',
      summary: null,
      threadId: null,
      turnId: null,
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
    });

    expect(validate(terminal)).toBe(true);
    expect(validate({ ...terminal, completedAt: null })).toBe(false);
    expect(validate({ ...terminal, completedAt: null, startedAt: null, status: 'queued' })).toBe(
      true
    );
    expect(validate({ ...terminal, completedAt: null, startedAt: null, status: 'running' })).toBe(
      false
    );
    expect(
      validate({
        ...terminal,
        completedAt: '2026-07-05T00:00:02.000Z',
        startedAt: null,
        status: 'running',
      })
    ).toBe(false);

    const reversedInstants = {
      ...terminal,
      completedAt: '2026-07-05T01:30:00.000+01:00',
      startedAt: '2026-07-05T01:00:00.000Z',
    };
    expect(CapabilityCallSchema.safeParse(reversedInstants).success).toBe(false);
    expect(validate(reversedInstants)).toBe(true);
    expect(loadJsonSchema(capabilityCallSchemaUrl)).toMatchObject({
      description: expect.stringContaining('JSON Schema cannot compare sibling date-time values'),
    });
  });

  it('preserves system-prompt digest capability constraints', () => {
    const validate = createValidator(capabilityCallSchemaUrl);
    const terminal = CapabilityCallSchema.parse({
      agentSessionId: null,
      capabilityId: 'llm.responses',
      completedAt: '2026-07-05T00:00:02.000Z',
      errorCode: null,
      id: 'cap_00000000-0000-7b43-b8ca-b360c4c6c4f4',
      startedAt: '2026-07-05T00:00:01.000Z',
      status: 'succeeded',
      summary: null,
      threadId: null,
      turnId: null,
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
    });
    const systemPromptDigest = `sha256:${'a'.repeat(64)}`;
    const samples: ReadonlyArray<{ input: unknown; name: string; valid: boolean }> = [
      {
        input: { ...terminal, systemPromptDigest },
        name: 'a gateway-entry digest',
        valid: true,
      },
      {
        input: { ...terminal, capabilityId: 'inference.local.quick_chat' },
        name: 'a non-gateway call without a digest',
        valid: true,
      },
      {
        input: {
          ...terminal,
          capabilityId: 'inference.local.quick_chat',
          systemPromptDigest,
        },
        name: 'a non-gateway digest',
        valid: false,
      },
    ];

    for (const sample of samples) {
      expect(CapabilityCallSchema.safeParse(sample.input).success, `${sample.name} live`).toBe(
        sample.valid
      );
      expect(validate(sample.input), `${sample.name} exported`).toBe(sample.valid);
    }
  });
});
