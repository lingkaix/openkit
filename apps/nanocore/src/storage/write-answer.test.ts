import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  ANSWERS_NO_RECORD,
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageWrite,
  type StorageReadContext,
  type StorageWriteContext,
} from './core-write-operation-table.js';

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
