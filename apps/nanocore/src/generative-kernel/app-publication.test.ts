import { expect, it } from 'vitest';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  onlyReceiptTells,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';

const base = {
  op: 'test.create-app',
  families: ['app'] as const,
  createsApp: true as const,
  bindSubject: () => '',
  validateInput: () => null,
  validateOutput: () => null,
  authorize: () => ({ allowed: true as const, grant: null }),
  handler: () => null,
};

it('registration refuses app creation on reads, writes without receipts and other families', () => {
  const read = { ...base, kind: 'read' as const };
  const noReceipt = {
    ...base,
    kind: 'write' as const,
    receipt: { mode: 'none' as const },
    answer: ANSWERS_NO_RECORD,
  };
  const wrongFamily = {
    ...noReceipt,
    families: ['workspace'] as const,
    receipt: {
      mode: 'required' as const,
      commandName: base.op,
      authorizeReplay: base.authorize,
      checkPriorEffectOnMiss: (
        _tx: unknown,
        _input: unknown,
        expired: StoredIdempotencyReceipt | null
      ) => onlyReceiptTells(expired),
      keyFromInput: () => ({
        requestId: 'id',
        scope: {},
        semanticInput: {},
        responseKind: 'app',
        responseId: 'id',
      }),
    },
    answer: { requested: () => null, key: () => null, project: () => null },
  };
  for (const spec of [read, noReceipt, wrongFamily])
    expect(() => defineOwnerStorageOperations('Light Apps', { create: spec })).toThrow(
      'receipt-backed app write'
    );
});
