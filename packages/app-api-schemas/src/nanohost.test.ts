import { describe, expect, it } from 'vitest';

import { OpenKitAccessTokenScopeSchema } from './auth.js';
import {
  EnrollNanoHostRequestSchema,
  EnrollNanoHostResponseSchema,
  IssueNanoHostTransportTokenRequestSchema,
  IssueNanoHostTransportTokenResponseSchema,
  NanoHostRuntimeTargetStatusResponseSchema,
  NanoHostTransportTokenRecordSchema,
  NanoHostTransportTokenScopeSchema,
  NanoHostTransportTokenTypeSchema,
  RotateNanoHostTransportTokenRequestSchema,
  RotateNanoHostTransportTokenResponseSchema,
} from './nanohost.js';
import { NANOHOST_OPERATION_DEFINITIONS } from './nanohost-operations.js';

/**
 * S-2b-1 predicate start: NanoHost transport token class / schema surface.
 *
 * Contract: `docs/specs/20260802-nanohost_runtime_and_transport.md` requires a
 * dedicated Core Token projection with closed type and scope
 * `nanohost-transport`, distinct from human remote-access scopes owned by
 * `docs/specs/20260704-remote_auth_credential_bootstrap.md`.
 *
 * Prefer fail-on-absence: this file imports production schemas that do not
 * exist yet. Do not implement `nanohost.ts` here.
 */
describe('NanoHost transport token class schema', () => {
  it('exports a closed nanohost-transport token type', () => {
    expect(NanoHostTransportTokenTypeSchema.parse('nanohost-transport')).toBe('nanohost-transport');
    expect(() => NanoHostTransportTokenTypeSchema.parse('server-admin')).toThrow();
    expect(() => NanoHostTransportTokenTypeSchema.parse('workspace')).toThrow();
  });

  it('exports a closed nanohost-transport token scope', () => {
    expect(NanoHostTransportTokenScopeSchema.parse('nanohost-transport')).toBe(
      'nanohost-transport'
    );
    expect(() => NanoHostTransportTokenScopeSchema.parse('server-admin')).toThrow();
    expect(() => NanoHostTransportTokenScopeSchema.parse('workspace-readonly')).toThrow();
  });

  it('keeps human access-token scopes free of nanohost-transport', () => {
    expect(() => OpenKitAccessTokenScopeSchema.parse('nanohost-transport')).toThrow();
    expect(OpenKitAccessTokenScopeSchema.parse('server-admin')).toBe('server-admin');
  });

  it('defines a redacted Token record that rejects raw okt_ secret material', () => {
    const record = NanoHostTransportTokenRecordSchema.parse({
      tokenId: 'nhtok_00000000-0000-70cb-ad22-0520ba748398',
      ownerNanoHostIdentityId: 'integration_nanohost_primary',
      tokenType: 'nanohost-transport',
      scope: 'nanohost-transport',
      deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
      status: 'active',
      issuedAt: '2026-08-08T00:00:00.000Z',
      expiresAt: '2026-09-08T00:00:00.000Z',
      revokedAt: null,
      predecessorTokenId: null,
      rotationOverlapExpiresAt: null,
      responsibleServerAdminActorId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
      lastUsedAt: null,
      lastUsedChannel: null,
      lastUsedSource: null,
    });

    expect(record.scope).toBe('nanohost-transport');
    expect(record.tokenType).toBe('nanohost-transport');

    expect(() =>
      NanoHostTransportTokenRecordSchema.parse({
        ...record,
        lastUsedSource: 'okt_FAKE_d741',
      })
    ).toThrow();
  });
});

const redactedRecord = {
  tokenId: 'nhtok_00000000-0000-70cb-ad22-0520ba748398',
  ownerNanoHostIdentityId: 'integration_nanohost_primary',
  tokenType: 'nanohost-transport' as const,
  scope: 'nanohost-transport' as const,
  deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
  status: 'active' as const,
  issuedAt: '2026-08-08T00:00:00.000Z',
  expiresAt: '2026-09-08T00:00:00.000Z',
  revokedAt: null,
  predecessorTokenId: null,
  rotationOverlapExpiresAt: null,
  responsibleServerAdminActorId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
  lastUsedAt: null,
  lastUsedChannel: null,
  lastUsedSource: null,
};

/**
 * WP-2b R1 red: Enrollment And One-Time Delivery — general App API results carry
 * only redacted identity / token-ref / slot-result metadata. Raw `okt_` MUST NOT
 * appear as a response field.
 */
describe('NanoHost safe-sink App API schemas', () => {
  it('defines the strict configured RuntimeTarget observation response', () => {
    const response = NanoHostRuntimeTargetStatusResponseSchema.parse({
      identityId: 'integration_nanohost_primary',
      deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
      connectionGeneration: 3,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: 'hepoch_019af584-8888-7abc-8123-456789abcdef',
      observedAt: '2026-08-15T01:02:03.000Z',
    });

    expect(Object.keys(response).sort()).toEqual(
      [
        'identityId',
        'deploymentId',
        'connectionGeneration',
        'predecessorFenced',
        'ready',
        'freshEmpty',
        'physicalEpoch',
        'observedAt',
      ].sort()
    );
    expect(() =>
      NanoHostRuntimeTargetStatusResponseSchema.parse({ ...response, targetId: 'caller-selected' })
    ).toThrow();
    expect(() =>
      NanoHostRuntimeTargetStatusResponseSchema.parse({ ...response, connectionGeneration: 0 })
    ).toThrow();
    expect(() =>
      NanoHostRuntimeTargetStatusResponseSchema.parse({ ...response, observedAt: 'not-a-time' })
    ).toThrow();
  });

  it('requires an explicit nullable physical Epoch with canonical typed UUIDv7 syntax', () => {
    const observation = {
      identityId: 'integration_nanohost_primary',
      deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
      connectionGeneration: 3,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      observedAt: '2026-08-15T01:02:03.000Z',
    };
    const physicalEpoch = 'hepoch_019af584-8888-7abc-8123-456789abcdef';
    expect(
      NanoHostRuntimeTargetStatusResponseSchema.parse({ ...observation, physicalEpoch })
    ).toEqual({ ...observation, physicalEpoch });
    expect(
      NanoHostRuntimeTargetStatusResponseSchema.parse({
        ...observation,
        ready: false,
        freshEmpty: false,
        physicalEpoch: null,
      })
    ).toEqual({ ...observation, ready: false, freshEmpty: false, physicalEpoch: null });
    expect(NanoHostRuntimeTargetStatusResponseSchema.safeParse(observation).success).toBe(false);
    for (const invalid of [
      undefined,
      '',
      physicalEpoch.toUpperCase(),
      'a'.repeat(63),
      'a'.repeat(65),
      'g'.repeat(64),
      'pre-witness',
      1,
      {},
    ]) {
      expect(
        NanoHostRuntimeTargetStatusResponseSchema.safeParse({
          ...observation,
          physicalEpoch: invalid,
        }).success,
        `invalid physical Epoch: ${JSON.stringify(invalid)}`
      ).toBe(false);
    }
  });

  it('C1.1 changes the existing operation to canonical typed runtime epochs', () => {
    const operation = NANOHOST_OPERATION_DEFINITIONS['nanohost.runtime-target'];
    const observation = {
      identityId: 'host_019af584-8888-7abc-8123-456789abcdef',
      deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
      connectionGeneration: 3,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      observedAt: '2026-08-15T01:02:03.000Z',
      physicalEpoch: 'hepoch_019af584-8888-7abc-8123-456789abcdef',
    };
    expect(operation.outputSchema.parse(observation)).toEqual(observation);
    for (const physicalEpoch of [
      'a'.repeat(64),
      `hepoch_${'a'.repeat(64)}`,
      observation.physicalEpoch.replace('hepoch_', 'host_'),
      observation.physicalEpoch.replace('-7abc-', '-4abc-'),
      observation.physicalEpoch.replace('-8123-', '-c123-'),
      observation.physicalEpoch.toUpperCase(),
      null,
    ]) {
      expect(operation.outputSchema.safeParse({ ...observation, physicalEpoch }).success).toBe(
        false
      );
    }
    const unready = { ...observation, ready: false, freshEmpty: false, physicalEpoch: null };
    expect(operation.outputSchema.parse(unready)).toEqual(unready);
    expect(operation.outputSchema.safeParse({ ...observation, ready: false }).success).toBe(false);
    expect(operation).toMatchObject({
      binding: 'json',
      successStatus: 200,
      mutating: false,
      credentials: ['local-user', 'user-session', 'deployment-administrator'],
      scope: { kind: 'server' },
      target: { kind: 'configured-runtime-target' },
      policyOperation: 'api.call',
    });
    expect(operation.inputSchema.parse({})).toEqual({});
    expect(operation.inputSchema.safeParse({ identityId: observation.identityId }).success).toBe(
      false
    );
  });

  it('keeps configured identity, deployment, and filesystem targets out of App API input', () => {
    expect(
      EnrollNanoHostRequestSchema.parse({
        targetSlot: 'A',
        expiresAt: '2026-09-08T00:00:00.000Z',
      })
    ).toEqual({
      targetSlot: 'A',
      expiresAt: '2026-09-08T00:00:00.000Z',
    });

    expect(() =>
      EnrollNanoHostRequestSchema.parse({
        identityId: 'integration_attacker_selected',
        deploymentId: 'dep_00000000-0000-7abc-85fb-9d6031c8c952',
        targetSlot: 'A',
        expiresAt: '2026-09-08T00:00:00.000Z',
        sink: {
          secretPath: '/tmp/attacker-selected.token',
          companionPath: '/tmp/attacker-selected.meta',
        },
      })
    ).toThrow();

    expect(() =>
      IssueNanoHostTransportTokenRequestSchema.parse({
        ownerNanoHostIdentityId: 'integration_attacker_selected',
        deploymentId: 'dep_00000000-0000-7abc-85fb-9d6031c8c952',
        targetSlot: 'B',
        expiresAt: '2026-09-08T00:00:00.000Z',
        sink: {
          secretPath: '/tmp/attacker-selected.token',
          companionPath: '/tmp/attacker-selected.meta',
        },
      })
    ).toThrow();

    expect(() =>
      RotateNanoHostTransportTokenRequestSchema.parse({
        overlapSeconds: 60,
        targetSlot: 'B',
      })
    ).toThrow();
  });

  it('rejects raw okt_ fields on enroll, issue, and rotate responses', () => {
    const slotResult = { slot: 'A' as const, status: 'written' as const, issuanceGeneration: 1 };

    const enroll = EnrollNanoHostResponseSchema.parse({
      identityId: 'integration_nanohost_primary',
      deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
      credentialRef: 'nanohost-token:tok_00000000-0000-70cb-ad22-0520ba748398',
      targetSlot: 'A',
      slotResult,
      record: redactedRecord,
    });
    expect(enroll.slotResult).toEqual(slotResult);
    expect(enroll).not.toHaveProperty('token');

    const issued = IssueNanoHostTransportTokenResponseSchema.parse({
      credentialRef: 'nanohost-token:tok_00000000-0000-70cb-ad22-0520ba748398',
      targetSlot: 'A',
      slotResult,
      record: redactedRecord,
    });
    expect(issued).not.toHaveProperty('token');
    expect(JSON.stringify(issued)).not.toContain('okt_');

    const rotated = RotateNanoHostTransportTokenResponseSchema.parse({
      credentialRef: 'nanohost-token:tok_00000000-0000-7c09-b269-c276b58022d7',
      targetSlot: 'B',
      slotResult: { slot: 'B', status: 'written', issuanceGeneration: 2 },
      record: {
        ...redactedRecord,
        tokenId: 'nhtok_00000000-0000-7c09-b269-c276b58022d7',
        predecessorTokenId: 'nhtok_00000000-0000-772a-932b-2071399fdc10',
      },
      rotatedRecord: {
        ...redactedRecord,
        status: 'rotated',
        tokenId: 'nhtok_00000000-0000-772a-932b-2071399fdc10',
      },
    });
    expect(rotated).not.toHaveProperty('token');
    expect(JSON.stringify(rotated)).not.toContain('okt_');

    expect(() =>
      IssueNanoHostTransportTokenResponseSchema.parse({
        token: 'okt_FAKE_ce30',
        targetSlot: 'A',
        slotResult,
        record: redactedRecord,
      })
    ).toThrow();

    expect(() =>
      RotateNanoHostTransportTokenResponseSchema.parse({
        token: 'okt_FAKE_89a4',
        targetSlot: 'B',
        slotResult: { slot: 'B', status: 'written', issuanceGeneration: 2 },
        record: redactedRecord,
        rotatedRecord: redactedRecord,
      })
    ).toThrow();
  });
});
