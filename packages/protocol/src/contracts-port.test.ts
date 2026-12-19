import { describe, expect, it, vi } from 'vitest';
import { contractsPort, type LifecycleEdgeId, type LifecycleVersionEvidence } from './index.js';

describe('P01 protocol identity and retained format', () => {
  it('canonicalizes input using the protocol encoder', () => {
    expect(contractsPort.canonicalize({ z: 'last', a: 'first' })).toBe('{"a":"first","z":"last"}');
  });

  it('rejects an unsupported revision before it calls the family decoder', () => {
    const decode = vi.fn();
    expect(() => contractsPort.decodeRetainedV1({ schemaVersion: 2 }, decode)).toThrow(
      'Unsupported retained record format.'
    );
    expect(decode).not.toHaveBeenCalled();
  });

  it('preserves the family decoder’s error for a supported revision', () => {
    const error = new TypeError('Invalid test payload.');
    const decode = () => {
      throw error;
    };
    expect(() => contractsPort.decodeRetainedV1({ schemaVersion: 1 }, decode)).toThrow(error);
  });
});

describe('P01 lifecycle writer and version evidence', () => {
  // V1 is the Execution writer's Volume reservation in worker-storage-binding-records.ts.
  const reservation = {
    ownerModule: 'Execution',
    object: 'Volume',
    edgeId: 'V1',
    originalKey: 'volume-1',
    currentState: 'Ready',
    nextState: 'Attached',
    versionEvidence: { kind: 'revision', expected: 2, actual: 2 },
    liveAuthority: true,
  } as const;

  it('checks a supplied transition and owner against the registered Volume writer', () => {
    const verify = (edgeId: string) =>
      contractsPort.verifyLifecycleGate({ ...reservation, edgeId: edgeId as LifecycleEdgeId });
    expect(verify('V1').edge.id).toBe('V1');
    expect(() => verify('V99')).toThrow(/unknown or removed lifecycle transition/);
    expect(() =>
      contractsPort.verifyLifecycleGate({ ...reservation, ownerModule: 'History' })
    ).toThrow(expect.objectContaining({ code: 'owner_mismatch' }));
  });

  it.each([{}, { kind: 'unknown', expected: 2, actual: 2 }])(
    'refuses unrecognized version evidence %j before Volume attachment',
    (versionEvidence) => {
      expect(() =>
        contractsPort.verifyLifecycleGate({
          ...reservation,
          versionEvidence: versionEvidence as LifecycleVersionEvidence,
        })
      ).toThrow(expect.objectContaining({ code: 'missing_version_evidence' }));
    }
  );

  it('requires a string or safe integer for both Knowledge publication generations', () => {
    const publish = (expected: unknown, actual: unknown) =>
      contractsPort.verifyObjectFactGate({
        ownerModule: 'Knowledge',
        object: 'KnowledgePage',
        originalKey: 'server',
        versionEvidence: { kind: 'generation', expected, actual } as LifecycleVersionEvidence,
        liveAuthority: true,
      });
    expect(publish('base', 'base').name).toBe('KnowledgePage');
    expect(publish(0, 0).name).toBe('KnowledgePage');
    expect(() => publish(1, '1')).toThrow(expect.objectContaining({ code: 'generation_conflict' }));
    expect(() => publish(false, false)).toThrow(
      expect.objectContaining({ code: 'missing_version_evidence' })
    );
  });
});
