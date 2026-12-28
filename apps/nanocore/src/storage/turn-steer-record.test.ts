import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import { holdInstruction } from '../runtime/turn-steer-obligations.js';
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import { besideResult } from '../test-support/outside-host.js';
import {
  type SteerInput,
  type SteerReport,
  type SteerResult,
  steerItemId,
  turnSteerOperations,
} from '../turns/turn-steer-operations.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { DEFAULT_IDEMPOTENCY_TTL_MS } from './core-write-operation-table.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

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
  const caller = {
    kind: 'user' as const,
    userId: OWNER,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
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
  const known = () => client().read(targetNow, find, { ...input, ...other });
  const targetNow = await target();
  expect(await known()).toMatchObject({ result: null, delivery: { operationId: 'op_1' } });
  await store(ACCEPTED, reportOf('took it'));
  await expect(repeat(other)).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

  ageSteerEvidence('expired');
  expect(await repeat()).toMatchObject({ result: ACCEPTED });
  await expect(repeat(other)).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
});

function ageSteerEvidence(state: 'expired' | 'pruned') {
  const { workspace } = fixture;
  const now = Date.now();
  const created = new Date(now - DEFAULT_IDEMPOTENCY_TTL_MS).toISOString();
  const expires = new Date(now).toISOString();
  // Once the receipt is gone, the retained Audit time proves ordinary expiry.
  workspace.transaction(() => {
    expect(
      workspace
        .prepare(
          "UPDATE audit_events SET created_at = ?, occurred_at = ? WHERE action = 'task.steer' AND request_id = ?"
        )
        .run(created, created, input.requestId).changes
    ).toBe(1);
    expect(
      workspace
        .prepare(
          "UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE command_name = 'task.steer' AND request_id = ?"
        )
        .run(created, expires, input.requestId).changes
    ).toBe(1);
    if (state === 'pruned') removeSteerReceipt();
  })();
}

function removeSteerReceipt() {
  expect(
    fixture.workspace
      .prepare(
        "DELETE FROM idempotency_requests WHERE command_name = 'task.steer' AND request_id = ?"
      )
      .run(input.requestId).changes
  ).toBe(1);
}

it('replays a proved instruction after its seven-day receipt has been removed', async () => {
  // A-PRT-104, A-PRT-105
  await store(ACCEPTED, reportOf('took it'));
  ageSteerEvidence('pruned');
  expect(await repeat()).toMatchObject({ result: ACCEPTED });
  await expect(repeat({ text: 'Look at the docs' })).rejects.toMatchObject({
    code: 'idempotency_key_conflict',
  });
});

it('requires recovery for either input when a recent instruction loses its receipt', async () => {
  // A-PRT-106
  const other = { text: 'Look at the docs' };
  await store(ACCEPTED, reportOf('took it'));
  removeSteerReceipt();
  await expect(repeat()).rejects.toMatchObject({ code: 'recovery_required' });
  await expect(repeat(other)).rejects.toMatchObject({ code: 'recovery_required' });
});

it('runs dispatch and holdInstruction twice for the same instruction without changing stored state and sends once', async () => {
  const { dataRoot, workspaceId } = fixture;
  const attemptId = allocateEntityId('attempt');
  const queueEntryId = 'q_repeat_1';
  const launchId = allocateEntityId('launch');
  const now = new Date().toISOString();
  fixture.core
    .prepare(
      `INSERT INTO scheduler_admission_entries (
         backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
         server_admin_token_id, credential_ref_json, workspace_cwd, workspace_roots_json,
         workspace_id, thread_id, turn_id, input_id, input_digest, requested_agent_id,
         enqueued_at, status, schema_version
       ) VALUES (?, ?, ?, ?, ?, NULL, NULL, '/workspace', '["/workspace"]', ?, ?, ?, ?, ?, 'codex-a', ?, 'dispatched', 1)`
    )
    .run(
      'nanohost',
      '6'.repeat(64),
      queueEntryId,
      `req_${queueEntryId}`,
      JSON.stringify({ kind: 'user', id: OWNER }),
      workspaceId,
      input.threadId,
      input.turnId,
      `in_${queueEntryId}`,
      '7'.repeat(64),
      now
    );
  fixture.core
    .prepare(
      `INSERT INTO scheduler_execution_attempts (
         attempt_id, queue_entry_id, workspace_id, thread_id, turn_id, launch_id, input_ref,
         phase, disposition, deadline, created_at, schema_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 'accepted', '2099-01-01T00:00:00.000Z', ?, 1)`
    )
    .run(
      attemptId,
      queueEntryId,
      workspaceId,
      input.threadId,
      input.turnId,
      launchId,
      `in_${queueEntryId}`,
      now
    );

  // Open a fresh steer instruction on this Turn.
  const freshInput: SteerInput = {
    ...input,
    requestId: randomUUID(),
    text: 'Check repeated dispatch idempotency',
  };
  const itemId = steerItemId(freshInput);
  await client().write(await target(), open, freshInput);

  const carrier = {
    operationId: 'op_repeat_1',
    harnessInstanceId: 'hinst_a',
    sequence: 0,
    executionId: attemptId,
  };
  const readObligations = () =>
    fixture.core
      .prepare(
        'SELECT input_obligations_json AS json FROM scheduler_execution_attempts WHERE attempt_id = ?'
      )
      .get(attemptId) as { readonly json: string | null };
  const readItemRows = () =>
    fixture.workspace
      .prepare(
        "SELECT revision, item_order, content_json, read_metadata_json FROM control_product_entries WHERE kind = 'item' AND id = ? ORDER BY revision"
      )
      .all(itemId);

  // First dispatch + holdInstruction writes the delivery and obligation.
  const firstDispatch = await client().write(await target(), dispatch, {
    ...freshInput,
    command: carrier,
  });
  await holdInstruction(dataRoot, attemptId, {
    itemId,
    requestId: freshInput.requestId,
    turnId: freshInput.turnId,
    inputDigest: firstDispatch.value.inputDigest,
    operationId: carrier.operationId,
    harnessInstanceId: carrier.harnessInstanceId,
    sequence: carrier.sequence,
  });
  const afterFirst = {
    items: readItemRows(),
    obligations: readObligations().json,
    audits: stored().audits,
    receipts: stored().receipts,
  };
  expect(afterFirst.obligations).not.toBeNull();
  expect((JSON.parse(afterFirst.obligations!) as { inputs: unknown[] }).inputs).toHaveLength(1);

  // Second dispatch + holdInstruction for the EXACT same carrier (as when a broker rechecks after
  // dropping a decision settled while no poll waited) changes nothing in storage and returns the
  // exact same delivery payload.
  const secondDispatch = await client().write(await target(), dispatch, {
    ...freshInput,
    command: carrier,
  });
  await holdInstruction(dataRoot, attemptId, {
    itemId,
    requestId: freshInput.requestId,
    turnId: freshInput.turnId,
    inputDigest: secondDispatch.value.inputDigest,
    operationId: carrier.operationId,
    harnessInstanceId: carrier.harnessInstanceId,
    sequence: carrier.sequence,
  });
  expect(secondDispatch.value).toEqual(firstDispatch.value);
  expect({
    items: readItemRows(),
    obligations: readObligations().json,
    audits: stored().audits,
    receipts: stored().receipts,
  }).toEqual(afterFirst);

  // End-to-end through the broker: Poll 1 starts dispatch+holdInstruction on A and serves idle B;
  // A's first run finishes with no waiting poll (dropped); Poll 2 re-runs dispatch+holdInstruction
  // cleanly and sends A's steer command ONCE.
  const broker = createWorkerHarnessBroker({
    dataRoot,
    gateway: {} as GatewayModule,
    runtimeConfig: {} as RuntimeConfigManager,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });
  const routes = new Hono();
  broker.mountRoutes(routes as never);
  const sandboxBindingRef = 'sbind_steer_repeat';
  const sandboxIntegrationBindingRef = 'sibind_steer_repeat';
  const headers = {
    'content-type': 'application/json',
    'x-openkit-sandbox-binding': sandboxBindingRef,
    'x-openkit-integration-binding': sandboxIntegrationBindingRef,
  };
  const post = (route: 'poll' | 'result', body: object) =>
    routes.request(`http://local/worker-control/harness/${route}`, {
      method: 'POST',
      headers: route === 'poll' ? headers : besideResult(headers),
      body: JSON.stringify({ schemaVersion: 2, ...body }),
    });
  const poll = async (
    harnesses: readonly { readonly harnessInstanceId: string; readonly nextSequence: number }[]
  ) => {
    const res = await post('poll', {
      report: {
        contract: 'openkit-worker-v2',
        adapters: [
          { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] },
          { kind: 'pi', nativeVersion: '1.11.0', features: [] },
        ],
      },
      harnesses,
    });
    expect([200, 204]).toContain(res.status);
    return res.status === 200
      ? ((await res.json()) as {
          readonly harnessInstanceId: string;
          readonly operationId: string;
          readonly sequence: number;
        })
      : null;
  };
  broker.registerHarness({
    harnessInstanceId: 'hinst_a',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'codex',
  });
  broker.registerHarness({
    harnessInstanceId: 'hinst_b',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'pi',
  });

  const brokerSteerInput: SteerInput = {
    ...input,
    requestId: randomUUID(),
    text: 'Deliver once across two dispatches',
  };
  const brokerItemId = steerItemId(brokerSteerInput);
  await client().write(await target(), open, brokerSteerInput);
  const brokerOpId = 'op_broker_once';
  let releaseFirstRun!: () => void;
  const firstRunGate = new Promise<void>((resolve) => {
    releaseFirstRun = resolve;
  });
  const firstRunDone = Promise.withResolvers<void>();
  let prepareCount = 0;
  let brokerInputDigest = '';
  const steerPromise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    async (place) => {
      prepareCount += 1;
      if (prepareCount === 1) await firstRunGate;
      const dispatched = await client().write(await target(), dispatch, {
        ...brokerSteerInput,
        command: { operationId: brokerOpId, executionId: attemptId, ...place },
      });
      brokerInputDigest = dispatched.value.inputDigest;
      await holdInstruction(dataRoot, attemptId, {
        itemId: brokerItemId,
        requestId: brokerSteerInput.requestId,
        turnId: brokerSteerInput.turnId,
        inputDigest: dispatched.value.inputDigest,
        operationId: brokerOpId,
        ...place,
      });
      if (prepareCount === 1) firstRunDone.resolve();
      return {
        workspaceId,
        threadId: brokerSteerInput.threadId,
        launchId,
        packageSnapshotId: `aep_${brokerSteerInput.turnId}`,
        harnessHandleId: 'hnd_a',
        turnId: brokerSteerInput.turnId,
        turnSequence: 1,
        leaseId: attemptId,
        inputItemId: brokerItemId,
        inputDigest: dispatched.value.inputDigest,
        input: dispatched.value.text,
      };
    },
    undefined,
    { harnessInstanceId: 'hinst_a', record: async ({ fingerprint }) => fingerprint }
  );

  // Poll 1 asks A and sibling B concurrently; B resolves immediately so Poll 1 serves B while A's
  // first real dispatch+holdInstruction is still pending.
  const siblingTurnId = allocateEntityId('tu');
  const siblingItemId = allocateEntityId('it');
  const siblingDigest = 'c'.repeat(64);
  const siblingBPromise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    async () => ({
      workspaceId,
      threadId: brokerSteerInput.threadId,
      launchId: allocateEntityId('launch'),
      packageSnapshotId: `aep_${siblingTurnId}`,
      harnessHandleId: 'hnd_b',
      turnId: siblingTurnId,
      turnSequence: 1,
      leaseId: 'att_b',
      inputItemId: siblingItemId,
      inputDigest: siblingDigest,
      input: 'Fast sibling steer B',
    }),
    undefined,
    { harnessInstanceId: 'hinst_b', record: async ({ fingerprint }) => fingerprint }
  );
  const servedB = (await poll([]))!;
  expect(prepareCount).toBe(1);
  expect(servedB).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 0 });
  expect(
    (
      await post('result', {
        ...servedB,
        disposition: 'succeeded',
        body: {
          state: 'accepted',
          turnId: siblingTurnId,
          inputItemId: siblingItemId,
          inputDigest: siblingDigest,
        },
      })
    ).status
  ).toBe(204);
  expect(await siblingBPromise).toMatchObject({ disposition: 'succeeded' });

  // Release first dispatch+holdInstruction while no poll waits -> writes once, dropped by broker.
  releaseFirstRun();
  await firstRunDone.promise;
  // Let the broker discard the completed preparation before the next poll.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const afterBrokerFirst = {
    items: fixture.workspace
      .prepare(
        "SELECT revision, item_order, content_json, read_metadata_json FROM control_product_entries WHERE kind = 'item' AND id = ? ORDER BY revision"
      )
      .all(brokerItemId),
    obligations: readObligations().json,
  };

  // Poll 2 re-runs dispatch+holdInstruction (2nd call), writes nothing new, and sends A ONCE.
  const sentA = (await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0 },
    { harnessInstanceId: 'hinst_b', nextSequence: 1 },
  ]))!;
  expect(prepareCount).toBe(2);
  expect(sentA).toMatchObject({ harnessInstanceId: 'hinst_a', sequence: 0 });
  expect({
    items: fixture.workspace
      .prepare(
        "SELECT revision, item_order, content_json, read_metadata_json FROM control_product_entries WHERE kind = 'item' AND id = ? ORDER BY revision"
      )
      .all(brokerItemId),
    obligations: readObligations().json,
  }).toEqual(afterBrokerFirst);

  expect(
    (
      await post('result', {
        ...sentA,
        disposition: 'succeeded',
        body: {
          state: 'accepted',
          turnId: brokerSteerInput.turnId,
          inputItemId: brokerItemId,
          inputDigest: brokerInputDigest,
        },
      })
    ).status
  ).toBe(204);
  expect(await steerPromise).toMatchObject({ disposition: 'succeeded' });
  expect(
    await poll([
      { harnessInstanceId: 'hinst_a', nextSequence: 1 },
      { harnessInstanceId: 'hinst_b', nextSequence: 1 },
    ])
  ).toBeNull();

  // If the Turn ends before the second dispatch, the second dispatch refuses with steer_target_stale.
  await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), input.turnId, {
    outcome: 'interrupted',
  });
  await expect(
    client().write(await target(), dispatch, { ...freshInput, command: carrier })
  ).rejects.toMatchObject({ code: 'steer_target_stale' });

  broker.unregisterHarness(sandboxBindingRef);
});
