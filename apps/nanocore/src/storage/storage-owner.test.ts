import { describe, expect, it } from 'vitest';
import { type StorageOccurrence, storageRequestId } from './storage-owner.js';

const inbound: StorageOccurrence<'nanohost', 'relay-pairing-audit'> = {
  deploymentId: 'dev',
  sourceOwner: 'nanohost',
  verb: 'relay-pairing-audit',
  occurrenceKey: 'host/event/é',
};

describe('storage request ID', () => {
  it('matches URL-namespace UUIDv5 over the UTF-8 canonical occurrence tuple', () => {
    expect(storageRequestId(inbound)).toBe('b7e4a156-14c7-5c3c-b69f-9b84f7222561');
  });

  it('keeps semantic changes on the original ID for conflict detection', () => {
    const first = {
      ...inbound,
      requestId: storageRequestId(inbound),
      target: 'first-target',
      expectedGeneration: 'first-generation',
      inputDigest: 'sha256:first',
    };
    const second = {
      ...first,
      target: 'second-target',
      expectedGeneration: 'second-generation',
      inputDigest: 'sha256:second',
    };
    expect(storageRequestId(first)).toBe(storageRequestId(second));
    expect(storageRequestId({ ...inbound, occurrenceKey: 'host/event/other' })).not.toBe(
      storageRequestId(first)
    );
  });

  it('refuses an occurrence that has no canonical UTF-8 identity', () => {
    expect(() => storageRequestId({ ...inbound, occurrenceKey: '\ud800' })).toThrow();
  });
});
