import { describe, expect, it } from 'vitest';
import {
  CreateReceiptLiveResultSchema,
  liveCreateReceiptOutcome,
} from './nanohost-create-receipt.js';
import {
  createNanoHostEffectRequest,
  nanoHostIncarnationIdFromBackendSessionId,
} from './nanohost-effect-identity.js';

const id = 'sbxi_019af584-1234-7abc-8123-456789abcdef';
describe('Core-issued Sandbox identity', () => {
  it('addresses the original by full ID across packages and replays the same command', () => {
    const issue = (packageSnapshotId: string) =>
      createNanoHostEffectRequest(
        {
          backendSessionId: id,
          packageSnapshotId,
        },
        'attempt',
        'bridge.close',
        { sandboxId: id, attachmentGeneration: 2 }
      );
    const original = issue('first');
    expect(original.input).toMatchObject({
      incarnationId: id,
      sandboxId: id,
      backendSessionId: id,
    });
    expect(issue('first')).toEqual(original);
    expect(issue('second').requestId).not.toEqual(original.requestId);
  });
  it('accepts only the full Core identity and rejects package suffixes and locators', () => {
    expect(nanoHostIncarnationIdFromBackendSessionId(id)).toBe(id);
    for (const invalid of [
      id + '-0123456789abcdef',
      'nh-keplbp5c6sa3ohuf',
      id + '-xxx',
      id.toUpperCase(),
    ])
      expect(() => nanoHostIncarnationIdFromBackendSessionId(invalid)).toThrow();
  });

  it('rejects prerelease Close identities even with a matching original placement', () => {
    const sandboxId = 'nh-keplbp5c6sa3ohuf';
    const legacy = {
      backendSessionId: `${id}-4ee8b09a747f9257`,
      packageSnapshotId: 'snapshot_producer_pin',
      originalPlacement: { incarnationId: id, sandboxId },
    };
    const close = (backend: typeof legacy, subject: string) =>
      createNanoHostEffectRequest(backend, 'attempt', 'bridge.close', {
        sandboxId: subject,
        attachmentGeneration: 2,
      });
    expect(() => close(legacy, id)).toThrow();
    expect(() => close(legacy, sandboxId)).toThrow();
    expect(() => close({ ...legacy, backendSessionId: id }, sandboxId)).toThrow();
  });
  it('reads receipt diagnostics without copying either Host address to Core settlement', () => {
    const outcomeDigest = 'sha256:' + 'a'.repeat(64);
    const result = CreateReceiptLiveResultSchema.parse({
      requestId: 'b'.repeat(64),
      state: 'created',
      outcomeDigest,
      hostBinding: {
        mappingVersion: 1,
        locator: 'nh-keplbp5c6sa3ohuf',
        backendSessionId: `${id}-4ee8b09a747f9257`,
      },
    });
    expect(liveCreateReceiptOutcome(result)).toEqual({ kind: 'created', outcomeDigest });
  });
});
