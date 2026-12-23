import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { DEFAULT_IDEMPOTENCY_TTL_MS } from '../storage/core-write-operation-table.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { openThread } from './thread-commands.js';
import {
  type SteerInput,
  type SteerReport,
  type SteerResult,
  steerItemId,
  turnSteerOperations,
} from './turn-steer-operations.js';
import { workspaceHistory } from './work-history.js';
import { createTurn, endTurn } from './work-history-writes.js';

/*
 * The one record of an instruction to a running Worker, through its owner interface. The anchors are
 * in docs/core/fault-tolerance.md (A-FLT) and docs/core/protocol.md (A-PRT).
 */

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const CARRIER = {
  operationId: 'op_1',
  harnessInstanceId: 'hinst_1',
  sequence: 4,
  executionId: 'lease_1',
};
const KNOWN = { operationId: CARRIER.operationId, executionId: CARRIER.executionId };
const ACCEPTED: SteerResult = { disposition: 'accepted', reason: null, ...KNOWN };
const UNKNOWN: SteerResult = {
  disposition: 'unknown',
  reason: 'steer_outcome_unknown',
  ...KNOWN,
};
const reportOf = (words: string, command = CARRIER): SteerReport => ({
  fingerprint: sha256Hex(words),
  disposition: 'succeeded',
  command,
});
const { addReport, dispatch, find, open, settle } = turnSteerOperations.ops;

let fixture: StorageFixture;
let input: SteerInput;
let asCore: SteerInput;

const target = () => workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
const client = () => getCoreStorageClient(fixture.dataRoot);

beforeEach(async () => {
  fixture = createStorageFixture([OWNER]);
  const { dataRoot, workspaceId } = fixture;
  const caller = { kind: 'user' as const, userId: OWNER, isDeploymentAdministrator: false };
  const actor = { kind: 'user' as const, id: OWNER };
  const { id: threadId } = await openThread(workspaceHistory(dataRoot, workspaceId, caller), {
    actor,
    userId: OWNER,
    authentication: null,
    visibility: 'workspace',
    name: 'A Thread',
    requestId: randomUUID(),
  });
  const owner = { kind: 'workspace' as const, workspaceId };
  const turnId = allocateEntityId('tu');
  await createTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
    turn: {
      id: turnId,
      owner,
      threadId,
      triggerActor: actor,
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Do it',
    start: true,
  });
  input = {
    owner,
    caller,
    contentRoot: contentMount(dataRoot, owner).root,
    requestId: randomUUID(),
    actor,
    authentication: null,
    threadId,
    turnId,
    text: 'Look at the tests',
  };
  asCore = { ...input, caller: CORE_CALLER };
  await client().write(await target(), open, input);
  await client().write(await target(), dispatch, { ...input, command: CARRIER });
});
afterEach(() => fixture.close());

const store = async (result: SteerResult, report: SteerReport | null = null) =>
  (await client().write(await target(), settle, { ...asCore, result, report })).value;
const add = async (report: SteerReport) =>
  (await client().write(await target(), addReport, { ...asCore, report })).value;
const repeat = async (changes: Partial<SteerInput> = {}) =>
  (
    await client().findReplay(await target(), settle, {
      ...asCore,
      ...changes,
      result: UNKNOWN,
      report: null,
    })
  )?.value;

/** Everything that is stored about the instruction. */
function stored() {
  const all = (sql: string, ...values: unknown[]) => fixture.workspace.prepare(sql).all(...values);
  const itemId = steerItemId(input);
  return {
    items: all(
      "SELECT revision, item_order, content_json, read_metadata_json FROM control_product_entries WHERE kind = 'item' AND id = ? ORDER BY revision",
      itemId
    ) as {
      revision: number;
      item_order: number;
      content_json: string;
      read_metadata_json: string;
    }[],
    completions: all(
      "SELECT id FROM control_product_entries WHERE kind = 'event' AND json_extract(identity_json, '$.type') = 'item-completed'"
    ).length,
    audits: all("SELECT outcome FROM audit_events WHERE action = 'task.steer'"),
    receipts: all("SELECT response_id FROM idempotency_requests WHERE command_name = 'task.steer'"),
  };
}

it('keeps the first answer and adds one report of the carrying command that came after it', async () => {
  // A-PRT-103, A-PRT-105, A-FLT-75
  const report = reportOf('took it');
  expect(await store(UNKNOWN)).toMatchObject({ result: UNKNOWN, report: null });
  const before = stored();
  // A report about another command says nothing about this instruction.
  expect(await add(reportOf('other', { ...CARRIER, sequence: 5 }))).toMatchObject({ report: null });
  // The same report through the ordinary way finds the answer, and changes nothing.
  expect(await store(ACCEPTED, report)).toMatchObject({ result: UNKNOWN, report: null });
  expect(stored()).toEqual(before);

  const { command: _command, ...told } = report;
  const kept = { ...told, isLate: true };
  expect(await add(report)).toMatchObject({ result: UNKNOWN, report: kept });
  const after = stored();
  expect(after).toMatchObject({ completions: 1, audits: before.audits, receipts: before.receipts });
  expect(after.items).toHaveLength(before.items.length + 1);
  // The reader sees the same Item at the same place.
  const shown = ({ items }: typeof after) => {
    const { item_order, read_metadata_json } = items.at(-1)!;
    return { item_order, facts: JSON.parse(read_metadata_json) };
  };
  expect(shown(after)).toEqual(shown(before));

  // The same report again, and one that contradicts it, change nothing.
  expect(await add(report)).toMatchObject({ report: kept });
  expect(await add(reportOf('did not take it'))).toMatchObject({ report: kept });
  expect(stored()).toEqual(after);
  expect(await repeat()).toMatchObject({ result: UNKNOWN });
});

it('stores a report with the answer at once, and only one about the carrying command', async () => {
  // A-PRT-103, A-FLT-60
  const before = stored();
  await expect(
    store(ACCEPTED, reportOf('took it', { ...CARRIER, operationId: 'op_2' }))
  ).rejects.toMatchObject({ code: 'recovery_required' });
  expect(stored()).toEqual(before);
  const { command: _command, ...kept } = reportOf('took it');
  const known = { result: ACCEPTED, report: kept };
  expect(await store(ACCEPTED, reportOf('took it'))).toMatchObject(known);
  // The end of the wait comes too late to be the answer.
  expect(await store(UNKNOWN)).toMatchObject(known);
  expect(stored()).toMatchObject({ completions: 1, audits: [{ outcome: 'succeeded' }] });
});

it('takes the answer and the report after the end of the Turn has sealed the instruction', async () => {
  // A-FLT-75, A-FLT-76; transition I2 in docs/core/lifecycle-contract.json
  const { dataRoot, workspaceId } = fixture;
  await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), input.turnId, {
    outcome: 'interrupted',
  });
  const sealed = stored();
  expect(sealed).toMatchObject({ completions: 1, audits: [], receipts: [] });
  expect(await store(ACCEPTED, reportOf('took it'))).toMatchObject({ result: ACCEPTED });
  const after = stored();
  expect(after).toMatchObject({ completions: 1, audits: [{ outcome: 'succeeded' }] });
  expect(after.receipts).toHaveLength(1);
  expect(after.items.at(-1)!.read_metadata_json).toBe(sealed.items.at(-1)!.read_metadata_json);
  expect(await repeat()).toMatchObject({ result: ACCEPTED });
});

it('answers a repeat only while the evidence about the first request is whole', async () => {
  // A-PRT-104, A-PRT-105, A-PRT-106
  const other = { text: 'Look at the docs' };
  const { workspace } = fixture;
  const known = () => client().read(targetNow, find, { ...input, ...other });
  const targetNow = await target();
  expect(await known()).toMatchObject({ result: null, delivery: { operationId: 'op_1' } });
  await store(ACCEPTED, reportOf('took it'));
  await expect(repeat(other)).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

  const [receipt] = workspace
    .prepare("SELECT * FROM idempotency_requests WHERE command_name = 'task.steer'")
    .all() as [Record<string, unknown>];
  const now = Date.now();
  const past = (ms: number) => new Date(now - ms).toISOString();
  workspace
    .prepare('UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_key = ?')
    .run(past(DEFAULT_IDEMPOTENCY_TTL_MS), past(0), receipt.request_key);
  // Its age ended the receipt, and the Item still tells what was asked and what became of it.
  expect(await repeat()).toMatchObject({ result: ACCEPTED });
  await expect(repeat(other)).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

  // A receipt that is gone too early is lost evidence, whatever is asked now.
  workspace.prepare("DELETE FROM idempotency_requests WHERE command_name = 'task.steer'").run();
  await expect(repeat()).rejects.toMatchObject({ code: 'recovery_required' });
  await expect(repeat(other)).rejects.toMatchObject({ code: 'recovery_required' });
});
