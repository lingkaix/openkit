import { describe, expect, it } from 'vitest';
import { allocateEntityId } from './entity-id.js';
import { SandboxParticipantIdSchema } from './ids.js';
import { SandboxParticipantIncarnationSchema } from './sandbox-participant.js';

const subject = {
  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  dbGeneration: 7,
  sandboxId: 'nh-keplbp5c6sa3ohuf',
  incarnationId: 'sbxi_019af584-1234-7abc-8123-456789abcdef',
};

describe('retained NanoHost participant identity', () => {
  it('allocates a canonical participant distinct from a group locator or UUIDv5', () => {
    expect(SandboxParticipantIdSchema.parse(allocateEntityId('sp'))).toMatch(/^sp_/);
    expect(SandboxParticipantIdSchema.safeParse('pg-u2-a101').success).toBe(false);
    expect(
      SandboxParticipantIdSchema.safeParse('sp_019af584-1000-5abc-8123-456789abcdef').success
    ).toBe(false);
  });

  it('requires the original Workspace generation field, not a claimed accepted generation', () => {
    expect(SandboxParticipantIncarnationSchema.parse(subject)).toEqual(subject);
    const { dbGeneration, ...placement } = subject;
    expect(
      SandboxParticipantIncarnationSchema.safeParse({
        ...placement,
        acceptedDbGeneration: dbGeneration,
      }).success
    ).toBe(false);
    expect(
      SandboxParticipantIncarnationSchema.safeParse({ ...placement, dbGeneration: 0 }).success
    ).toBe(false);
  });
});
