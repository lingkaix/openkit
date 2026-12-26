import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  type EarlierRequest,
  executeRegisteredStorageWrite,
  onlyReceiptTells,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StoredIdempotencyReceipt,
} from './core-write-operation-table.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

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
        commandName: 'relay-pairing-audit',
        ttlMs: null,
        keyFromInput: ({ eventId, digest }: Delivery) => ({
          requestId: eventId,
          scope: { channel: 'one' },
          semanticInput: { digest },
          responseKind: 'storage-receipt',
          responseId: eventId,
        }),
        authorizeReplay: allowed,
        checkPriorEffectOnMiss: (
          _tx: unknown,
          _input: unknown,
          expired: StoredIdempotencyReceipt | null
        ) => onlyReceiptTells(expired),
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

/** Records one note under an id that each attempt allocates anew. */
function note(
  requestId: string,
  text: string,
  checkPriorEffectOnMiss: () => EarlierRequest = () => 'never-happened',
  options: { replayOnly?: true } = {}
) {
  const auditEventId = allocateEntityId('aud');
  interface Note {
    readonly requestId: string;
    readonly text: string;
    readonly auditEventId: string;
  }
  const allowed = () => ({ allowed: true as const, grant: null });
  const operations = defineOwnerStorageOperations('Entry', {
    note: {
      kind: 'write' as const,
      op: 'note',
      families: ['core'] as const,
      validateInput: (value: unknown) => value as Note,
      bindSubject: () => 'core',
      authorize: allowed,
      validateOutput: (value: unknown) => value as { readonly id: string; readonly text: string },
      answer: {
        requested: (_ctx: StorageReadContext, input: Note) => input.auditEventId,
        key: (result: { readonly id: string }) => result.id,
        project: (tx: StorageReadTx, input: Note) =>
          tx.get<{ id: string; text: string }>(
            'SELECT audit_event_id AS id, summary AS text FROM audit_events WHERE audit_event_id = ?',
            input.auditEventId
          )!,
      },
      receipt: {
        mode: 'required' as const,
        commandName: 'note',
        allocatedIdField: 'auditEventId' as const,
        keyFromInput: (input: Note) => ({
          requestId: input.requestId,
          scope: {},
          semanticInput: { text: input.text },
          responseKind: 'audit-event',
          responseId: input.auditEventId,
        }),
        authorizeReplay: allowed,
        checkPriorEffectOnMiss,
      },
      handler: (ctx: StorageWriteContext, input: Note) => {
        ctx.tx.run(
          `INSERT INTO audit_events (schema_version, audit_event_id, actor_json, category, action,
             resource, outcome, severity, summary, created_at, occurred_at)
           VALUES (1, ?, '{}', 'system', 'note', 'note', 'succeeded', 'info', ?, ?, ?)`,
          input.auditEventId,
          input.text,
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
    'note',
    { requestId, text, auditEventId },
    options
  );
}

it('lets no other command keep facts in its receipt', () => {
  const allowed = () => ({ allowed: true as const, grant: null });
  expect(() =>
    defineOwnerStorageOperations('Entry', {
      other: {
        kind: 'write' as const,
        op: 'other',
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
          commandName: 'relay-pairing-audit',
          keyFromInput: ({ eventId, digest }: Delivery) => ({
            requestId: eventId,
            scope: {},
            semanticInput: { digest },
            responseKind: 'storage-receipt',
            responseId: eventId,
          }),
          kept: { schema: z.unknown(), of: ({ digest }: Delivery) => digest },
          authorizeReplay: allowed,
          checkPriorEffectOnMiss: () => 'never-happened' as const,
        },
        handler: () => undefined,
      },
    })
  ).toThrow('may keep no facts');
});

it('A-PRT-2: answers a repeat with the record of the first attempt, whose id was allocated', () => {
  const first = note('request-1', 'words');
  expect(note('request-1', 'words')).toEqual({
    ...first,
    replayed: true,
    grownTurnStreams: undefined,
  });
  expect(() => note('request-1', 'other words')).toThrow(
    expect.objectContaining({ code: 'idempotency_key_conflict' })
  );
  expect((note('request-2', 'words').value as { id: string }).id).not.toBe(
    (first.value as { id: string }).id
  );
});

it('A-PRT-2: asks for a repeat under the rules of the write, and stores nothing', () => {
  const ask = (text: string, prior?: () => EarlierRequest) =>
    note('request-1', text, prior, { replayOnly: true });
  const stored = () => fixture.core.prepare('SELECT count(*) AS n FROM audit_events').get();

  expect(ask('words')).toEqual({ replayed: false, value: undefined });
  expect(() =>
    ask('words', () => {
      throw new StorageOperationRefusalError('recovery_required');
    })
  ).toThrow(expect.objectContaining({ code: 'recovery_required' }));
  expect(stored()).toEqual({ n: 0 });

  // The question left no receipt, so the write still runs.
  const first = note('request-1', 'words');
  expect(first.replayed).toBe(false);
  expect(ask('words')).toMatchObject({ replayed: true, value: first.value });
  expect(() => ask('other words')).toThrow(
    expect.objectContaining({ code: 'idempotency_key_conflict' })
  );
  expect(stored()).toEqual({ n: 1 });
});

describe('an allocated id after its receipt has expired', () => {
  const idOf = (result: ReturnType<typeof note>) => (result.value as { id: string }).id;
  const afterExpiry = () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2001-01-01T00:00:00.000Z') });
    const first = note('request-1', 'words');
    vi.useRealTimers();
    return idOf(first);
  };

  it('A-PRT-109: is a new one when no effect of the first attempt remains', () => {
    const first = afterExpiry();
    const second = note('request-1', 'words');
    expect(second.replayed).toBe(false);
    expect(idOf(second)).not.toBe(first);
    // The new receipt names the new record.
    expect(idOf(note('request-1', 'words'))).toBe(idOf(second));
  });

  it('A-PRT-106: writes nothing when the owner names no outcome, or cannot tell one', () => {
    afterExpiry();
    for (const outcome of ['unknown', undefined] as EarlierRequest[])
      expect(() => note('request-1', 'words', () => outcome)).toThrow(
        expect.objectContaining({ code: 'recovery_required' })
      );
    expect(fixture.core.prepare('SELECT count(*) AS n FROM audit_events').get()).toEqual({ n: 1 });
  });

  it('writes nothing when the owner still finds the first effect', () => {
    afterExpiry();
    const refuse = () => {
      throw new StorageOperationRefusalError('recovery_required');
    };
    expect(() => note('request-1', 'words', refuse)).toThrow(
      expect.objectContaining({ code: 'recovery_required' })
    );
    expect(fixture.core.prepare('SELECT count(*) AS n FROM audit_events').get()).toEqual({ n: 1 });
  });

  it('A-PRT-105: answers with the first record when the owner proves the same request', () => {
    const first = afterExpiry();
    const again = note('request-1', 'words', () => ({ repeats: first }));
    expect(again).toMatchObject({ replayed: true, value: { id: first, text: 'words' } });
    // The expired receipt is not made valid again: the next repeat asks the owner too.
    expect(() => note('request-1', 'words', () => 'key-used')).toThrow(
      expect.objectContaining({ code: 'idempotency_key_conflict' })
    );
    expect(fixture.core.prepare('SELECT count(*) AS n FROM audit_events').get()).toEqual({ n: 1 });
  });
});
