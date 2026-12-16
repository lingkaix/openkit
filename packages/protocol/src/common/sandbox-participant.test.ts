import { describe, expect, it } from 'vitest';
import { allocateEntityId } from './entity-id.js';
import { SandboxParticipantIdSchema } from './ids.js';
import {
  SandboxParticipantCloseResultSchema,
  SandboxParticipantFrozenCensusKeySchema,
  SandboxParticipantRevocationObservationSchema,
  SandboxParticipantSubjectSchema,
  sameSandboxParticipantSubject,
} from './sandbox-participant.js';

const subject = {
  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  dbGeneration: 7,
  sandboxId: 'sbxi_019af584-0000-7abc-8123-456789abcdef',
  incarnationId: 'sbxi_019af584-1234-7abc-8123-456789abcdef',
  participantId: 'sp_019af584-1000-7abc-8123-456789abcdef',
  runOccurrenceId: 'run_019af584-1000-7abc-8123-456789abcdef',
};

describe('NanoHost participant wire subjects', () => {
  it('allocates a canonical participant distinct from a group locator or UUIDv5', () => {
    expect(SandboxParticipantIdSchema.parse(allocateEntityId('sp'))).toMatch(/^sp_/);
    expect(SandboxParticipantIdSchema.safeParse('pg-u2-a101').success).toBe(false);
    expect(
      SandboxParticipantIdSchema.safeParse('sp_019af584-1000-5abc-8123-456789abcdef').success
    ).toBe(false);
  });

  it('matches the original Workspace generation instead of a claimed accepted generation', () => {
    const original = SandboxParticipantSubjectSchema.parse(subject);
    expect(sameSandboxParticipantSubject(original, { ...subject })).toBe(true);
    const stale = { ...subject, dbGeneration: 6, acceptedDbGeneration: 7 };
    expect(SandboxParticipantSubjectSchema.safeParse(stale).success).toBe(false);
    expect(sameSandboxParticipantSubject(original, stale)).toBe(false);
  });

  it('does not treat a member selector and closure state alone as exact proof', () => {
    const close = {
      ...subject,
      requestId: '0'.repeat(64),
      closeRef: 'close-u2-a',
      state: 'closed',
      proofKind: 'exact-member',
      physicalGroupId: 'pg-u2-a101',
    };
    expect(SandboxParticipantCloseResultSchema.safeParse(close).success).toBe(false);
    expect(
      SandboxParticipantCloseResultSchema.safeParse({
        ...close,
        fenceProofRef: 'fence-a',
        operationsProofRef: 'joined-a',
        groupAbsenceProofRef: 'absent-a',
        sourceDispositions: [],
        attachmentGeneration: 3,
      }).success
    ).toBe(true);
  });

  it('requires a positive Host fence for an observed revocation', () => {
    const revocation = { revocationRef: 'r-v1', revokedVersion: 'v1', scope: 'whole' };
    expect(
      SandboxParticipantRevocationObservationSchema.safeParse({
        ...revocation,
        state: 'observed',
        observer: 'host',
      }).success
    ).toBe(false);
    expect(
      SandboxParticipantRevocationObservationSchema.safeParse({
        ...revocation,
        state: 'not-observed',
      }).success
    ).toBe(true);
  });

  it('requires a frozen retirement reference and a duplicate-free original set', () => {
    const { workspaceId, dbGeneration, sandboxId, incarnationId, participantId } = subject;
    const census = {
      workspaceId,
      dbGeneration,
      sandboxId,
      incarnationId,
      membershipRevision: 2,
      originalMemberSet: [participantId],
    };
    expect(SandboxParticipantFrozenCensusKeySchema.safeParse(census).success).toBe(false);
    const frozen = { ...census, retirementRef: 'retirement-1' };
    expect(SandboxParticipantFrozenCensusKeySchema.safeParse(frozen).success).toBe(true);
    expect(
      SandboxParticipantFrozenCensusKeySchema.safeParse({
        ...frozen,
        originalMemberSet: [participantId, participantId],
      }).success
    ).toBe(false);
  });
});
