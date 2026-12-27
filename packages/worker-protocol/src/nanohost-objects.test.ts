import { describe, expect, it } from 'vitest';
import {
  HostDesiredSetSchema,
  HostObjectInventorySchema,
  NANOHOST_MAX_SANDBOX_SLOTS,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
  NANOHOST_OBJECTS_PER_SANDBOX_BUDGET,
} from './nanohost-objects.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const EPOCH = 'hepoch_01950000-0000-7000-8000-000000000001';
const RECEIPT_STORE = 'b'.repeat(64);

function makeDesiredObjects(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `img_${index}`,
    kind: 'image' as const,
    want: 'run' as const,
    spec: {
      operation: 'inspect' as const,
      imageDigest: DIGEST,
    },
  }));
}

function makeInventoryObjects(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `obj_${index}`,
    kind: 'sandbox' as const,
    phase: 'running' as const,
    attempt: 1,
    facts: { requestId: DIGEST, state: 'created', bridgeOpen: true },
  }));
}

describe('NanoHost object-exchange contract bounds', () => {
  it('derives maximum Sandbox slots from maxObjects and per-Sandbox object budget', () => {
    expect(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS).toBe(256);
    expect(NANOHOST_OBJECT_EXCHANGE_MAX_BYTES).toBe(1024 * 1024);
    expect(NANOHOST_OBJECTS_PER_SANDBOX_BUDGET).toBe(4);
    expect(NANOHOST_MAX_SANDBOX_SLOTS).toBe(64);
  });

  it('accepts a desired set at exact maxObjects and rejects maxObjects + 1', () => {
    const base = {
      schemaVersion: 1 as const,
      session: { physicalEpoch: EPOCH, connectionGeneration: 1 },
      revision: 1,
    };
    expect(
      HostDesiredSetSchema.safeParse({
        ...base,
        objects: makeDesiredObjects(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS),
      }).success
    ).toBe(true);
    expect(
      HostDesiredSetSchema.safeParse({
        ...base,
        objects: makeDesiredObjects(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS + 1),
      }).success
    ).toBe(false);
  });

  it('accepts an inventory at exact 2 * maxObjects statuses and rejects one above', () => {
    const base = {
      schemaVersion: 1 as const,
      session: {
        physicalEpoch: EPOCH,
        connectionGeneration: 1,
        receiptStoreId: RECEIPT_STORE,
      },
      seq: 1,
      appliedRevision: 1,
      health: { status: 'healthy' as const, ownerReviewLagMs: 0 },
    };
    const maxStatuses = NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS * 2;
    expect(
      HostObjectInventorySchema.safeParse({
        ...base,
        objects: makeInventoryObjects(maxStatuses),
      }).success
    ).toBe(true);
    expect(
      HostObjectInventorySchema.safeParse({
        ...base,
        objects: makeInventoryObjects(maxStatuses + 1),
      }).success
    ).toBe(false);
  });
});
