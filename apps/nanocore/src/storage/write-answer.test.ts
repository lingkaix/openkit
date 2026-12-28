import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { storageOperationRegistry } from '../storage-worker-entry.js';
import {
  ANSWERS_NO_RECORD,
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageWrite,
  type StorageAnswerSource,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from './core-write-operation-table.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

interface NoteInput {
  readonly id: string;
  readonly answerWith: string;
}

let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture(['usr_00000000-0000-7000-8000-000000000001']);
});
afterEach(() => fixture.close());

/** Stores one row and returns whatever id the caller tells the handler to return. */
function write(op: 'named' | 'unnamed', input: NoteInput) {
  const note = {
    kind: 'write' as const,
    families: ['workspace'] as const,
    validateInput: (payload: unknown) => payload as NoteInput,
    bindSubject: () => `workspace:${fixture.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as { readonly id: string },
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, { id, answerWith }: NoteInput) => {
      ctx.tx.run(
        `INSERT INTO audit_events (schema_version, audit_event_id, workspace_id, actor_json, category, action,
           resource, outcome, severity, summary, created_at, occurred_at)
         VALUES (1, ?, ?, '{}', 'system', 'note', 'note', 'succeeded', 'info', '', ?, ?)`,
        id,
        fixture.workspaceId,
        ctx.now,
        ctx.now
      );
      return { id: answerWith };
    },
  };
  const operations = defineOwnerStorageOperations('Entry', {
    named: {
      ...note,
      op: 'named',
      answer: {
        requested: (_ctx: StorageReadContext, payload: NoteInput) => payload.id,
        key: (result: { readonly id: string }) => result.id,
      },
    },
    unnamed: { ...note, op: 'unnamed', answer: ANSWERS_NO_RECORD },
  });
  return executeRegisteredStorageWrite(
    createStorageOperationRegistry([operations]),
    fixture.workspace,
    `workspace:${fixture.workspaceId}`,
    'workspace',
    1,
    op,
    input
  );
}

const stored = (id: string) =>
  fixture.workspace.prepare('SELECT 1 FROM audit_events WHERE audit_event_id = ?').get(id) !==
  undefined;

it('answers a write only with the record that its request names', () => {
  const id = allocateEntityId('aud');
  expect(() => write('named', { id, answerWith: allocateEntityId('aud') })).toThrow(
    expect.objectContaining({ code: 'integrity', commit: 'not-committed' })
  );
  expect(stored(id)).toBe(false);
  expect(write('named', { id, answerWith: id })).toMatchObject({
    replayed: false,
    value: { id },
  });
  expect(stored(id)).toBe(true);
});

it('refuses a record in the answer of a write that declares none', () => {
  const id = allocateEntityId('aud');
  expect(() => write('unnamed', { id, answerWith: id })).toThrow(
    expect.objectContaining({ code: 'integrity', commit: 'not-committed' })
  );
  expect(stored(id)).toBe(false);
});

it('N7-A1: passes no handler value to a receipted write by default, attaches declared freshWriteField on fresh writes only, and refuses overlap', () => {
  interface ReceiptNote {
    readonly id: string;
    readonly requestId: string;
    readonly overlap?: boolean;
  }
  const seenWritten: unknown[] = [];
  const allowed = () => ({ allowed: true as const, grant: null });
  const receiptOf = (commandName: string) => ({
    mode: 'required' as const,
    commandName,
    keyFromInput: ({ id, requestId }: ReceiptNote) => ({
      requestId,
      scope: {},
      semanticInput: { id },
      responseKind: 'audit-event',
      responseId: id,
    }),
    authorizeReplay: allowed,
    checkPriorEffectOnMiss: () => 'never-happened' as const,
  });
  const recordNote = (ctx: StorageWriteContext, { id }: ReceiptNote) => {
    ctx.tx.run(
      `INSERT INTO audit_events (schema_version, audit_event_id, workspace_id, actor_json, category, action,
         resource, outcome, severity, summary, created_at, occurred_at)
       VALUES (1, ?, ?, '{}', 'system', 'note', 'note', 'succeeded', 'info', '', ?, ?)`,
      id,
      fixture.workspaceId,
      ctx.now,
      ctx.now
    );
  };
  const operations = defineOwnerStorageOperations('Entry', {
    plainReceipted: {
      kind: 'write' as const,
      op: 'plain.receipted',
      families: ['workspace'] as const,
      validateInput: (payload: unknown) => payload as ReceiptNote,
      bindSubject: () => `workspace:${fixture.workspaceId}`,
      authorize: allowed,
      validateOutput: (value: unknown) =>
        value as { readonly id: string; readonly leaked?: unknown },
      answer: {
        requested: (_ctx: StorageReadContext, { id }: ReceiptNote) => id,
        key: (result: { readonly id: string }) => result.id,
        project: (
          _tx: StorageReadTx,
          { id }: ReceiptNote,
          source: StorageAnswerSource<unknown>
        ) => {
          seenWritten.push(source.written);
          return source.written !== undefined ? { id, leaked: source.written } : { id };
        },
      },
      receipt: receiptOf('plain.receipted'),
      handler: (ctx: StorageWriteContext, input: ReceiptNote) => {
        recordNote(ctx, input);
        return { shouldNeverLeak: true };
      },
    },
    freshFieldReceipted: {
      kind: 'write' as const,
      op: 'fresh.field.receipted',
      families: ['workspace'] as const,
      validateInput: (payload: unknown) => payload as ReceiptNote,
      bindSubject: () => `workspace:${fixture.workspaceId}`,
      authorize: allowed,
      validateOutput: (value: unknown) =>
        value as { readonly id: string; readonly extra?: { readonly count: number } },
      answer: {
        requested: (_ctx: StorageReadContext, { id }: ReceiptNote) => id,
        key: (result: { readonly id: string }) => result.id,
        freshWriteField: 'extra',
        project: (
          _tx: StorageReadTx,
          { id, overlap }: ReceiptNote,
          source: StorageAnswerSource<unknown>
        ) => {
          seenWritten.push(source.written);
          return overlap ? { id, extra: { count: 99 } } : { id };
        },
      },
      receipt: receiptOf('fresh.field.receipted'),
      handler: (ctx: StorageWriteContext, input: ReceiptNote) => {
        recordNote(ctx, input);
        return { count: 3 };
      },
    },
  });
  const registry = createStorageOperationRegistry([operations]);
  const run = (op: string, input: ReceiptNote) =>
    executeRegisteredStorageWrite<{
      readonly id: string;
      readonly extra?: unknown;
      readonly leaked?: unknown;
    }>(registry, fixture.workspace, `workspace:${fixture.workspaceId}`, 'workspace', 1, op, input);

  // 1. Default receipted write: project sees written === undefined and handler value never leaks.
  const id1 = allocateEntityId('aud');
  const plain = run('plain.receipted', { id: id1, requestId: 'req-plain-1' });
  expect(plain.replayed).toBe(false);
  expect(plain.value).toEqual({ id: id1 });
  expect(seenWritten.at(-1)).toBeUndefined();

  // 2. Declared freshWriteField: attached by table on fresh write, omitted on replay; project still sees written === undefined.
  const id2 = allocateEntityId('aud');
  const first = run('fresh.field.receipted', { id: id2, requestId: 'req-fresh-1' });
  expect(first.replayed).toBe(false);
  expect(first.value).toEqual({ id: id2, extra: { count: 3 } });
  expect(seenWritten.at(-1)).toBeUndefined();

  const replay = run('fresh.field.receipted', { id: id2, requestId: 'req-fresh-1' });
  expect(replay.replayed).toBe(true);
  expect(replay.value).toEqual({ id: id2 });

  // 3. Overlap with a field already returned by project is refused and rolled back.
  const id3 = allocateEntityId('aud');
  expect(() =>
    run('fresh.field.receipted', { id: id3, requestId: 'req-overlap-1', overlap: true })
  ).toThrow(expect.objectContaining({ code: 'integrity', commit: 'not-committed' }));
  expect(stored(id3)).toBe(false);
});

it('N7-A1: only Goal cancellations and Server rotation declare a fresh-write-only field in the real registry', () => {
  expect(storageOperationRegistry.receiptedFreshWriteFields).toEqual({
    'history.goal.cancel': 'affected',
    'history.goal.card.cancel': 'affected',
    'vault.reference.rotate-server-command': 'endedConnectorGrantIds',
  });
});
