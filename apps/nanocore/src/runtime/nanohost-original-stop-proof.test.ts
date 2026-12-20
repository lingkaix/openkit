/** Contract boundary tests for nanohost_original_stop_proof (O35 / M5 / S12). */
import { describe, expect, it } from 'vitest';
import {
  NanoHostRetirementProofSchema,
  nanoHostRetirementProofRef,
} from './nanohost-create-journal.js';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DIGEST_C = `sha256:${'c'.repeat(64)}`;
const REQUEST_HEX = '1'.repeat(64);
const EPOCH_1 = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const EPOCH_2 = 'hepoch_019af584-9999-7abc-8123-456789abcdef';
const INCARNATION = 'sbxi_019af584-0000-7abc-8123-456789abcdef';

function validProof(overrides: Record<string, unknown> = {}) {
  return {
    attemptId: 'att_019af584-0000-7abc-8123-456789abcdef',
    createRequestId: 'req_create_1',
    placementDigest: DIGEST_A,
    fenceRef: DIGEST_B,
    claim: {
      participantId: 'sp_019af584-0000-7abc-8123-456789abcde1',
      originalLaunchRef: 'launch_1',
      sandboxIncarnation: INCARNATION,
      dbGeneration: 1,
    },
    membership: {
      membershipRevision: 2,
      originalMemberSet: [
        'sp_019af584-0000-7abc-8123-456789abcde1',
        'sp_019af584-0000-7abc-8123-456789abcde2',
      ],
    },
    stop: {
      requestId: REQUEST_HEX,
      state: 'deleted' as const,
      proofKind: 'exact' as const,
      incarnationId: INCARNATION,
      sandboxId: INCARNATION,
      originPhysicalEpoch: EPOCH_1,
      observingPhysicalEpoch: EPOCH_1,
      writerObservation: {
        storageRef: 'vol_019af584-0000-7abc-8123-456789abcdef',
        scopeDigest: DIGEST_C,
        attachmentGeneration: 1,
        state: 'detached' as const,
      },
    },
    observer: {
      targetId: 'target_local',
      identityId: 'nh_019af584-0000-7abc-8123-456789abcdef',
      deploymentId: 'dep_019af584-0000-7abc-8123-456789abcdef',
      connectionGeneration: 1,
    },
    ...overrides,
  };
}

describe('nanohost_original_stop_proof contract boundary (O35 / S12)', () => {
  it('enforces exact vs epoch-fenced physical Epoch matching, writer observation, and canonical frozen membership on NanoHostRetirementProofSchema [S12]', () => {
    const exact = NanoHostRetirementProofSchema.parse(validProof());
    expect(exact.stop.proofKind).toBe('exact');

    const fenced = NanoHostRetirementProofSchema.parse(
      validProof({
        stop: {
          ...validProof().stop,
          proofKind: 'epoch-fenced',
          observingPhysicalEpoch: EPOCH_2,
        },
      })
    );
    expect(fenced.stop.proofKind).toBe('epoch-fenced');

    // Exact stop requires matching observing and origin Epochs; epoch-fenced requires distinct Epochs.
    expect(() =>
      NanoHostRetirementProofSchema.parse(
        validProof({
          stop: {
            ...validProof().stop,
            proofKind: 'exact',
            observingPhysicalEpoch: EPOCH_2,
          },
        })
      )
    ).toThrow();
    expect(() =>
      NanoHostRetirementProofSchema.parse(
        validProof({
          stop: {
            ...validProof().stop,
            proofKind: 'epoch-fenced',
            observingPhysicalEpoch: EPOCH_1,
          },
        })
      )
    ).toThrow();

    // Bare deleted without writerObservation and non-terminal stop-pending are refused.
    const { writerObservation: _omitted, ...stopWithoutWriter } = validProof().stop;
    expect(() =>
      NanoHostRetirementProofSchema.parse(validProof({ stop: stopWithoutWriter }))
    ).toThrow();
    expect(() =>
      NanoHostRetirementProofSchema.parse(
        validProof({ stop: { requestId: REQUEST_HEX, state: 'stop-pending' } })
      )
    ).toThrow();

    // Frozen membership must be strictly ordered, match membershipRevision, and include the original creator.
    expect(() =>
      NanoHostRetirementProofSchema.parse(
        validProof({
          membership: {
            membershipRevision: 2,
            originalMemberSet: [
              'sp_019af584-0000-7abc-8123-456789abcde2',
              'sp_019af584-0000-7abc-8123-456789abcde1',
            ],
          },
        })
      )
    ).toThrow();
    expect(() =>
      NanoHostRetirementProofSchema.parse(
        validProof({
          membership: {
            membershipRevision: 1,
            originalMemberSet: ['sp_019af584-0000-7abc-8123-456789abcde2'],
          },
        })
      )
    ).toThrow();
    expect(() =>
      NanoHostRetirementProofSchema.parse(
        validProof({
          membership: {
            membershipRevision: 3,
            originalMemberSet: [
              'sp_019af584-0000-7abc-8123-456789abcde1',
              'sp_019af584-0000-7abc-8123-456789abcde2',
            ],
          },
        })
      )
    ).toThrow();

    // Strict-object schema rejects unmodeled extra fields.
    expect(() =>
      NanoHostRetirementProofSchema.parse(validProof({ extraField: 'forged' }))
    ).toThrow();

    // Step reference derives one deterministic s5-stop:<hash> key scoped to the original release execution.
    const releaseRef = {
      execution: {
        owner: {
          kind: 'workspace' as const,
          workspaceId: 'ws_019af584-0000-7abc-8123-456789abcdef',
        },
        executionId: 'exec_1',
      },
      stepId: 'release-step-1',
    };
    const proofRef = nanoHostRetirementProofRef(releaseRef);
    expect(proofRef.execution).toEqual(releaseRef.execution);
    expect(proofRef.stepId).toMatch(/^s5-stop:[0-9a-f]{64}$/);
    expect(nanoHostRetirementProofRef(releaseRef)).toEqual(proofRef);
  });
});
