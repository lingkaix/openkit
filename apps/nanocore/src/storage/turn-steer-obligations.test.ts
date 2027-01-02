import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  claimWorkerTurnOffMain,
  updateWorkerAttemptOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import { submissionIdOf, withSubmissionMark } from '../runtime/submission-mark.js';
import {
  readOpenInstructions,
  type SentInstruction,
} from '../runtime/turn-steer-obligation-operations.js';
import { concludeInstruction, holdInstruction } from '../runtime/turn-steer-obligations.js';
import type { StorageReadTx } from './core-write-operation-table.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

/*
 * What an attempt still owes an instruction, through its owner interface. The anchors are A-FLT-75 and
 * A-FLT-76 in docs/core/fault-tolerance.md.
 */

let fixture: StorageFixture;
let attemptId: string;
let turnId: string;
let sequence: number;

beforeEach(async () => {
  const userId = allocateEntityId('usr');
  fixture = createStorageFixture([userId]);
  attemptId = allocateEntityId('attempt');
  turnId = allocateEntityId('tu');
  sequence = 0;
  await claimWorkerTurnOffMain(fixture.dataRoot, {
    backendId: 'nanohost',
    requestId: randomUUID(),
    workspaceId: fixture.workspaceId,
    threadId: allocateEntityId('th'),
    turnId,
    inputId: `in_${turnId}`,
    inputDigest: 'a'.repeat(64),
    triggerActor: { kind: 'user', id: userId },
    requestedAgentId: 'codex-a',
    attemptId,
    workspaceRoots: [],
    othersWaiting: null,
  });
  await updateWorkerAttemptOffMain(fixture.dataRoot, {
    kind: 'accept',
    attemptId,
    bindingRef: 'sbind_1',
    operationId: 'op_turn_1',
    deadline: '2099-01-01T00:00:00.000Z',
  });
});
afterEach(() => fixture.close());

/** An instruction with these words, and the exact bytes that the Worker gets. */
function instruction(words: string) {
  const itemId = allocateEntityId('it');
  const input = withSubmissionMark(words, itemId);
  sequence += 1;
  const sent: SentInstruction = {
    itemId,
    requestId: randomUUID(),
    turnId,
    inputDigest: sha256Hex(input),
    operationId: `op_${sequence}`,
    harnessInstanceId: 'hinst_1',
    sequence,
  };
  const consumed = { kind: 'consumed' as const, submissionId: submissionIdOf(itemId) };
  return { sent, itemId, consumed: { ...consumed, inputDigest: sent.inputDigest } };
}
const hold = (sent: SentInstruction) => holdInstruction(fixture.dataRoot, attemptId, sent);
const conclude = (finding: Parameters<typeof concludeInstruction>[2]) =>
  concludeInstruction(fixture.dataRoot, attemptId, finding);
const notDelivered = (itemId: string) =>
  conclude({ kind: 'not-delivered', itemId, decidedBy: 'worker', reason: 'busy' });

const open = () =>
  readOpenInstructions(
    {
      get: (sql: string, ...values: unknown[]) => fixture.core.prepare(sql).get(...values),
    } as StorageReadTx,
    attemptId
  );
const storedRecord = () => {
  const { stored } = fixture.core
    .prepare('SELECT input_obligations_json AS stored FROM scheduler_execution_attempts')
    .get() as { stored: string };
  return JSON.parse(stored);
};
const evidenceOf = (itemId: string) =>
  storedRecord().inputs.find((input: SentInstruction) => input.itemId === itemId).evidence;

it('holds an instruction once, and refuses other bytes or another command under its Item', async () => {
  const { sent } = instruction('Look at the tests');
  await hold(sent);
  await hold(sent);
  expect(open()).toEqual([sent.itemId]);
  for (const change of [
    { inputDigest: sha256Hex('Other words') },
    { operationId: 'op_other' },
    { requestId: randomUUID() },
  ])
    await expect(hold({ ...sent, ...change })).rejects.toMatchObject({ code: 'conflict' });
  expect(open()).toEqual([sent.itemId]);
});

it('ends only by the processing of exactly this input, and an equal text does not end it', async () => {
  const [first, second] = [instruction('Again'), instruction('Again')];
  await hold(first.sent);
  await hold(second.sent);
  for (const wrong of [
    { ...second.consumed, inputDigest: first.sent.inputDigest },
    { ...second.consumed, submissionId: submissionIdOf(allocateEntityId('it')) },
  ])
    await expect(conclude(wrong)).rejects.toMatchObject({ code: 'recovery_required' });
  expect(open()).toEqual([first.itemId, second.itemId]);
  await conclude(second.consumed);
  await conclude(second.consumed);
  expect(open()).toEqual([first.itemId]);
});

it('outlives its Turn and its attempt, and still takes the proof', async () => {
  const { sent, itemId, consumed } = instruction('Look at the tests');
  await hold(sent);
  await updateWorkerAttemptOffMain(fixture.dataRoot, {
    kind: 'close',
    attemptId,
    terminalCause: 'completed',
  });
  expect(open()).toEqual([itemId]);
  // A closed attempt takes no other instruction, because no Worker can get it.
  await expect(hold(instruction('Too late').sent)).rejects.toMatchObject({ code: 'conflict' });
  await hold(sent);
  await conclude(consumed);
  expect(open()).toEqual([]);
});

it('ends when the instruction had no effect, and the proof that it was processed outweighs that', async () => {
  const { sent, itemId, consumed } = instruction('Look at the tests');
  await hold(sent);
  await notDelivered(itemId);
  expect(open()).toEqual([]);
  expect(evidenceOf(itemId)).toMatchObject({ kind: 'not-delivered', reason: 'busy' });
  await conclude(consumed);
  const processed = evidenceOf(itemId);
  expect(processed).toMatchObject({ kind: 'consumed' });
  await notDelivered(itemId);
  expect(evidenceOf(itemId)).toEqual(processed);
});

it('keeps what a later version added to the record, and reads the attempt only from its row', async () => {
  // A-EVO-15
  const [first, second] = [instruction('First'), instruction('Second')];
  await hold(first.sent);
  await conclude(first.consumed);
  const later = storedRecord();
  later.phase = 'closed';
  later.turnId = allocateEntityId('tu');
  later.inputs[0].note = 'about the input';
  later.inputs[0].evidence.note = 'about the proof';
  fixture.core
    .prepare('UPDATE scheduler_execution_attempts SET input_obligations_json = ?')
    .run(JSON.stringify(later));

  await hold(second.sent);
  await notDelivered(second.itemId);
  const { inputs, ...record } = storedRecord();
  const { inputs: before, ...added } = later;
  expect(record).toEqual(added);
  expect(inputs[0]).toEqual(before[0]);
  expect(evidenceOf(second.itemId)).toMatchObject({ kind: 'not-delivered' });
});
