import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageWrite,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from './core-write-operation-table.js';

interface Delivery {
  readonly eventId: string;
  readonly digest: string;
}

let fixture: StorageFixture;
let handled: number;
beforeEach(() => {
  fixture = createStorageFixture(['usr_00000000-0000-7000-8000-000000000001']);
  handled = 0;
});
afterEach(() => {
  vi.useRealTimers();
  return fixture.close();
});

/** Receives one delivery of an outside sender, which may send the same one again at any time. */
function receive(payload: Delivery) {
  const allowed = () => ({ allowed: true as const, grant: null });
  const operations = defineOwnerStorageOperations('Entry', {
    inbound: {
      kind: 'write' as const,
      op: 'inbound',
      families: ['core'] as const,
      validateInput: (value: unknown) => value as Delivery,
      bindSubject: () => 'core',
      authorize: allowed,
      validateOutput: (value: unknown) => value as { readonly eventId: string },
      answer: {
        requested: (_ctx: StorageReadContext, { eventId }: Delivery) => eventId,
        key: (result: { readonly eventId: string }) => result.eventId,
        project: (_tx: StorageReadTx, { eventId }: Delivery) => ({ eventId }),
      },
      receipt: {
        mode: 'required' as const,
        commandName: 'channel.inbound',
        ttlMs: null,
        keyFromInput: ({ eventId, digest }: Delivery) => ({
          requestId: eventId,
          scope: { channel: 'one' },
          semanticInput: { digest },
          responseKind: 'storage-receipt',
          responseId: eventId,
        }),
        authorizeReplay: allowed,
        checkPriorEffectOnMiss: () => undefined,
      },
      handler: (ctx: StorageWriteContext) => {
        handled += 1;
        ctx.tx.run(
          `INSERT INTO audit_events (schema_version, audit_event_id, actor_json, category, action,
             resource, outcome, severity, summary, created_at, occurred_at)
           VALUES (1, ?, '{}', 'system', 'note', 'note', 'succeeded', 'info', '', ?, ?)`,
          allocateEntityId('aud'),
          ctx.now,
          ctx.now
        );
      },
    },
  });
  return executeRegisteredStorageWrite(
    createStorageOperationRegistry([operations]),
    fixture.core,
    'core',
    'core',
    1,
    'inbound',
    payload
  );
}

it('finds a delivery that is kept forever, however old it is', () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2001-01-01T00:00:00.000Z') });
  expect(receive({ eventId: 'event-1', digest: 'a' })).toMatchObject({ replayed: false });
  vi.useRealTimers();

  expect(receive({ eventId: 'event-1', digest: 'a' })).toMatchObject({ replayed: true });
  expect(() => receive({ eventId: 'event-1', digest: 'b' })).toThrow(
    expect.objectContaining({ code: 'idempotency_key_conflict' })
  );
  expect(handled).toBe(1);
});
