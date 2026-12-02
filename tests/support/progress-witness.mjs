/** Opt-in real NanoHost L3, with B as the only Sandbox.
 * Phase 2 adds warm B while A is blocked, cold B behind A, and two-resident refill.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { openTaskModeWorkerThread } from '../../apps/nanocore/e2e/_lib/task-mode-worker-thread.mjs';
import { canonical, execute, save, sha } from '../../scripts/release-safety.mjs';
import { listenWitnessProxy } from './progress-witness-proxy.mts';

const admitPath = '/api/nanohost/transport/session/admit';
const readinessPath = '/api/nanohost/transport/session/readiness';
const createResultPath = '/api/nanohost/transport/effects/sandbox.create/result';
const harnessPollPath = '/worker-control/harness/poll';
const qualifiedReleaseError = 'Worker storage original placement requires qualified release proof.';
const heldSlotError = 'A held Work Slot blocks the whole one-slot v0.2.0 target.';
const port = 18081;
/** Core listener behind the witness's unchanged Host rendezvous port. */
export const witnessCorePort = 18082;

/** Relays the real Core consumer on one upstream connection per Host connection. */
async function interceptCoreResults(report, coldCreate) {
  let captured;
  let close;
  let restarted = false;
  const proxy = await listenWitnessProxy({
    port,
    destination: `http://127.0.0.1:${witnessCorePort}`,
    observedPaths: [admitPath, readinessPath, createResultPath, harnessPollPath],
    onError: (error) => {
      report.interceptorError ??= error;
    },
    async observe({ path, body, connection, dropReply, forward }) {
      if (path === admitPath) {
        const reply = await forward();
        if (reply.headers[':status'] === 200)
          connection.generation = JSON.parse(reply.body.toString()).connectionGeneration;
        return reply;
      }
      if (path === harnessPollPath) {
        const reply = await forward();
        if (coldCreate || restarted || reply.headers[':status'] !== 200) return reply;
        const command = JSON.parse(reply.body.toString());
        if (command.operation !== 'session.close') return reply;
        // Core made the real delivery decision. The original Host never receives this close.
        close ??= {
          operationId: command.operationId,
          harnessInstanceId: command.harnessInstanceId,
          sequence: command.sequence,
          connectionGeneration: connection.generation,
        };
        assert.equal(command.operationId, close.operationId);
        dropReply();
        return;
      }
      if (path === readinessPath) {
        const reply = await forward();
        if (reply.headers[':status'] === 204)
          connection.physicalEpoch = JSON.parse(body.toString()).physicalEpoch;
        return reply;
      }
      const { requestId, failureCode, providerNativeId, sandboxId, state, storage } = JSON.parse(
        body.toString()
      );
      // The distinct post-retirement refill is not the original recovery receipt.
      if (
        (!coldCreate && captured) ||
        (report.deliveries.at(-1)?.stage === 'replay-ack' && requestId !== captured.requestId)
      )
        return await forward();
      assert.match(requestId, /^[0-9a-f]{64}$/);
      assert.equal(failureCode, undefined, 'Host returned a failed Create before the recovery cut');
      assert.ok(providerNativeId, 'Host result must carry a provider native ID');
      assert.ok(Number.isSafeInteger(connection.generation));
      assert.match(connection.physicalEpoch, /^hepoch_[0-9a-f-]+$/);
      const delivery = {
        connectionGeneration: connection.generation,
        physicalEpoch: connection.physicalEpoch,
        requestId,
        providerNativeId,
        providerAddress: sandboxId,
        bodyDigest: sha(body),
        receiptDigest: `sha256:${sha(canonical({ state, storage, sandboxId, providerNativeId }))}`,
      };
      if (!captured) {
        assert.equal(restarted, false);
        captured = delivery;
        if (!coldCreate) {
          const reply = await forward();
          report.deliveries.push({
            ...delivery,
            stage: 'live-create-result',
            status: reply.headers[':status'],
          });
          return reply;
        }
        report.deliveries.push({ ...delivery, stage: 'held-before-consumer' });
        return;
      }
      if (!restarted) return;
      assert.equal(
        delivery.bodyDigest,
        captured.bodyDigest,
        'Host must redeliver the exact original bytes'
      );
      assert.ok(delivery.connectionGeneration > captured.connectionGeneration);
      assert.equal(
        delivery.physicalEpoch,
        captured.physicalEpoch,
        'The surviving Host must keep its physical Epoch'
      );
      const reply = await forward();
      const status = reply.headers[':status'];
      if (status !== 204 || reply.body.length > 0) {
        report.deliveries.push({
          ...delivery,
          stage: 'consumer-refused',
          status,
          detail: reply.body.toString(),
        });
        return reply;
      }
      if (!report.deliveries.some((entry) => entry.stage === 'first-ack-lost')) {
        report.deliveries.push({ ...delivery, stage: 'first-ack-lost', status });
        connection.cut();
        return;
      }
      report.deliveries.push({ ...delivery, stage: 'replay-ack', status });
      return reply;
    },
  });
  return {
    captured: () => captured,
    closeCommand: () => close,
    cut: proxy.pause,
    close: proxy.close,
    afterRestart() {
      restarted = true;
      proxy.resume();
    },
  };
}

/** Read the committed Workspace journal through an independent read-only SQLite connection. */
function readConsumption(data, workspaceId, receipt) {
  assert.match(workspaceId, /^ws_[0-9a-f-]+$/);
  const db = new DatabaseSync(path.join(data, 'workspaces', workspaceId, 'db/workspace.sqlite'), {
    readOnly: true,
  });
  try {
    const steps = db
      .prepare(`
      SELECT execution_id AS executionId, step_id AS stepId, state, control_json AS control,
        inspected_execution_id AS inspectedExecutionId, inspected_step_id AS inspectedStepId
      FROM control_execution_steps
      WHERE json_extract(invocation_json, '$.carriage.operation') = 'sandbox.create'
        AND json_extract(invocation_json, '$.carriage.requestId') = ?
      ORDER BY execution_id, ordinal`)
      .all(receipt.requestId);
    const original = steps.filter((row) => JSON.parse(row.control).kind === 'materialize');
    assert.equal(
      original.length,
      1,
      'The Workspace journal must own the exact original Create step'
    );
    const [intent] = original;
    const linked = steps.filter((row) => {
      const control = JSON.parse(row.control);
      return (
        control.kind === 'consume-receipt' &&
        row.state === 'completed' &&
        row.inspectedExecutionId === intent.executionId &&
        row.inspectedStepId === intent.stepId
      );
    });
    return {
      originalStep: intent.stepId,
      originalState: intent.state,
      originalDeadline: Number(BigInt(JSON.parse(intent.control).deadlineUnixNano) / 1_000_000n),
      completed: linked.map((row) => ({
        stepId: row.stepId,
        receiptDigest: JSON.parse(row.control).outputRefs[0],
      })),
    };
  } finally {
    db.close();
  }
}

/** Observe the exact held or released original in the NanoHost owner's Native journal. */
function readPlacement(data, incarnation) {
  const db = new DatabaseSync(path.join(data, 'server/extensions/nanohost/state.sqlite'), {
    readOnly: true,
  });
  try {
    return db
      .prepare(`
      SELECT r.sandbox_runtime_id AS incarnation, r.origin_host_epoch_id AS physicalEpoch,
        r.provider_address AS providerAddress, r.provider_native_id AS providerNativeId,
        r.create_attempt_id AS attemptId, r.create_operation_id AS requestId,
        r.storage_ref AS storageRef, r.writer_generation AS writerGeneration,
        r.lifecycle_state AS lifecycleState, r.health_state AS healthState,
        r.drain_state AS drainState, r.cleanup_state AS cleanupState,
        r.release_proof_ref AS releaseProof,
        r.runtime_target_id AS runtimeTargetId, t.slot_count AS slots, b.state AS writerState,
        b.current_sandbox_binding_ref AS attachedBinding,
        t.ready AS ready, t.physical_epoch AS targetEpoch, t.connection_generation AS targetGeneration,
        (SELECT count(*) FROM worker_storage_participants p
          WHERE p.storage_ref = r.storage_ref AND p.attachment_generation = r.writer_generation
            AND p.release_proof_ref IS NULL) AS heldParticipants
      FROM sandbox_runtime_records r JOIN worker_storage_bindings b USING (storage_ref)
        JOIN nanohost_runtime_targets t ON t.target_id = r.runtime_target_id
      WHERE r.sandbox_runtime_id = ?`)
      .get(incarnation);
  } finally {
    db.close();
  }
}

/** Correlate the original placement to the retained admission of the expected public Turn. */
function readAdmission(data, attemptId) {
  const db = new DatabaseSync(path.join(data, 'server/db/core.sqlite'), { readOnly: true });
  try {
    return db
      .prepare(`SELECT workspace_id AS workspaceId, thread_id AS threadId,
      turn_id AS turnId FROM scheduler_execution_attempts WHERE attempt_id = ?`)
      .get(attemptId);
  } finally {
    db.close();
  }
}

/** Read only the external Gateway process's bounded scalar observations. */
async function providerEvents(control) {
  try {
    const lines = await fs.readFile(path.join(control, 'provider.ndjson'), 'utf8');
    return lines
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Poll observable barriers with the original deadline as a hard cap. */
async function observe(label, deadline, read) {
  while (Date.now() < deadline) {
    const observed = await read();
    if (observed) return observed;
    await delay(50);
  }
  throw Error(`${label} was not observed by the deadline`);
}

/** One ordinary Worker Thread with a fresh nonce through the existing App fixture. */
async function openThread(operation, name) {
  return openTaskModeWorkerThread(
    (id, input) =>
      operation(id, {
        ...input,
        requestId: randomUUID(),
        ...(id === 'thread.create' ? { visibility: 'workspace' } : {}),
      }),
    name,
    'Progress witness'
  );
}

/** Require terminal output read from the exact admitted Turn. */
async function observeTurn(operation, scope, expected, deadline) {
  const turn = await observe('terminal Worker Turn', deadline, async () => {
    const current = await operation('turn.read', scope, false);
    return ['completed', 'failed', 'cancelled', 'interrupted'].includes(current.status) && current;
  });
  const items = await operation('thread.items', {
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
  });
  if (turn.status !== 'completed') {
    const detail = items.items.find(
      (item) => item.turnId === scope.turnId && item.type === 'error'
    );
    throw Error(
      `Worker Turn ${scope.turnId} ended ${turn.status}${detail?.message ? `: ${detail.message}` : ''}`
    );
  }
  assert.equal(turn.agentId, 'agent_pi');
  assert.equal(items.nextCursor, null);
  const final = items.items.filter(
    (item) =>
      item.turnId === scope.turnId &&
      item.type === 'assistant-message' &&
      item.status === 'completed' &&
      item.text === expected
  );
  assert.equal(
    final.length,
    1,
    'The admitted Worker Turn must publish the fresh witness reply once'
  );
  return { turnId: scope.turnId, itemId: final[0].id };
}

/** Demand ordinary retirement through a second disjoint Thread, then prove the one slot refilled. */
async function verifyRefill({ operation, data, original, control, reply }) {
  const scope = await openThread(operation, 'Progress witness refill');
  const startedAt = new Date().toISOString();
  try {
    const admitted = await operation('turn.start', {
      ...scope,
      requestId: randomUUID(),
      input: 'Reply with the current progress witness marker.',
    });
    const output = await observeTurn(
      operation,
      { ...scope, turnId: admitted.id },
      reply,
      Date.now() + 120_000
    );
    const retired = readPlacement(data, original.incarnation);
    assert.ok(retired?.releaseProof, 'The original placement must have a qualified release proof');
    assert.equal(retired.heldParticipants, 0, 'The original writer must be detached');
    assert.equal(retired.writerState, 'idle');
    assert.equal(retired.attachedBinding, null);
    const events = await providerEvents(control);
    const accepted = events.find(
      (event) =>
        event.stage === 'provider-accepted' &&
        event.incarnation !== original.incarnation &&
        event.physicalEpoch === original.physicalEpoch
    );
    assert.ok(
      accepted,
      'Refill must reach the real provider with a different incarnation in the same Epoch'
    );
    const refill = readPlacement(data, accepted.incarnation);
    assert.equal(refill?.runtimeTargetId, original.runtimeTargetId);
    assert.equal(refill?.providerNativeId, accepted.providerNativeId);
    return { status: 'pass', output, releaseProof: retired.releaseProof, refill };
  } catch (error) {
    const logs = await execute('docker', ['logs', '--since', startedAt, 'golden-path-app']);
    const firstError = `${logs.stdout}\n${logs.stderr}`
      .split('\n')
      .find((line) => line.includes(qualifiedReleaseError) || line.includes(heldSlotError));
    if (firstError && readPlacement(data, original.incarnation)?.releaseProof === null)
      return { status: 'unreached', firstError };
    throw error;
  }
}

/** Read the real Worker final and capture by the original Turn and storage generation. */
function readCloseBasis(data, original, turn, close) {
  const native = new DatabaseSync(path.join(data, 'server/extensions/nanohost/state.sqlite'), {
    readOnly: true,
  });
  const workspace = new DatabaseSync(
    path.join(data, 'workspaces', turn.workspaceId, 'db/workspace.sqlite'),
    { readOnly: true }
  );
  try {
    return {
      final: native
        .prepare(`SELECT record_key AS recordKey, accepted_at AS acceptedAt
        FROM worker_control_records WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
        AND operation = 'final_status'`)
        .get(turn.workspaceId, turn.threadId, turn.turnId),
      capture: workspace
        .prepare(`SELECT collection_id AS collectionId
        FROM workspace_snapshot_collections WHERE workspace_id = ? AND storage_ref = ?
        AND json_extract(identity_json, '$.turnId') = ?
        AND json_extract(identity_json, '$.attachmentGeneration') = ?
        AND collection_id LIKE 'release-%'`)
        .get(turn.workspaceId, original.storageRef, turn.turnId, original.writerGeneration),
      close: native
        .prepare(`SELECT operation, operation_id AS operationId,
        operation_sequence AS sequence, operation_state AS state FROM harness_instance_records
        WHERE harness_instance_id = ? AND sandbox_runtime_id = ?`)
        .get(close.harnessInstanceId, original.incarnation),
    };
  } finally {
    workspace.close();
    native.close();
  }
}

/** Read the scheduler's actual no-effect capacity decision for the contender. */
function readCapacityRefusal(data, turnId) {
  const db = new DatabaseSync(path.join(data, 'server/db/core.sqlite'), { readOnly: true });
  try {
    return db
      .prepare(`SELECT attempt_id AS attemptId, terminal_cause AS reason
      FROM scheduler_execution_attempts WHERE turn_id = ? AND phase = 'closed'
      AND operation_id IS NULL AND terminal_cause = 'backend-busy'`)
      .get(turnId);
  } finally {
    db.close();
  }
}

/** Exercise the scheduler after an actual same-Epoch close owner is lost. */
async function witnessFenceReclaim({
  data,
  control,
  original,
  turn,
  receipt,
  core,
  operation,
  report,
  restart,
  setReply,
}) {
  const deadline = Date.now() + 120_000;
  const result = await observe('live Core Create acknowledgement', deadline, () => {
    if (report.interceptorError) throw Error(report.interceptorError);
    return report.deliveries.find((delivery) => delivery.stage === 'live-create-result');
  });
  assert.equal(result.status, 204);
  const consumed = readConsumption(data, turn.workspaceId, receipt);
  report.consumption = { status: 'fail', after: consumed };
  assert.equal(consumed.completed.length, 1);
  assert.equal(consumed.completed[0].receiptDigest, receipt.receiptDigest);
  assert.equal(
    readPlacement(data, original.incarnation)?.providerNativeId,
    receipt.providerNativeId
  );
  report.consumption.status = 'pass';
  const close = await observe(
    'original Harness session.close before Host receipt',
    deadline,
    () => {
      if (report.interceptorError) throw Error(report.interceptorError);
      return core.closeCommand();
    }
  );
  const basis = readCloseBasis(data, original, turn, close);
  assert.ok(
    basis.final && basis.capture,
    'The original accepted final and capture must precede the cut'
  );
  assert.equal(basis.close?.operation, 'session.close');
  assert.equal(basis.close.operationId, close.operationId);
  assert.equal(basis.close.sequence, close.sequence);
  report.closeBarrier = { ...close, ...basis };

  // The live owner has a 300 s close budget. Let its own expiry persist the fence before the cut.
  const isFenced = (live) =>
    live?.lifecycleState === 'failed' &&
    live.drainState === 'draining' &&
    live.cleanupState === 'unknown' &&
    live.releaseProof === null;
  report.fenceBeforeRestart = await observe(
    'live owner fences the original lost close',
    Date.now() + 310_000,
    () => {
      const live = readPlacement(data, original.incarnation);
      const retained = readCloseBasis(data, original, turn, close).close;
      if (
        isFenced(live) &&
        retained?.operationId === close.operationId &&
        retained.state === 'unknown'
      )
        return live;
    }
  );
  await restart();
  const latch = await observe(
    'stranded fenced latch on the original ready Epoch',
    Date.now() + 120_000,
    () => {
      const live = readPlacement(data, original.incarnation);
      if (!live?.ready) return;
      assert.equal(
        live.targetEpoch,
        original.physicalEpoch,
        'The test requires the same surviving Host Epoch'
      );
      if (live.targetGeneration <= close.connectionGeneration || !isFenced(live)) return;
      assert.ok(
        live.attachedBinding && live.heldParticipants > 0,
        'The fence must still charge the original placement'
      );
      return live;
    }
  );
  report.reclaim = { status: 'unreached', latch };

  setReply(`RECLAIM ${randomUUID()}`);
  const scope = await openThread(operation, 'Fence reclaim contender');
  const turnInput = {
    ...scope,
    requestId: randomUUID(),
    input: 'Reply after reclaiming the held slot.',
  };
  const next = await operation('turn.start', turnInput);
  const decision = await observe(
    'reclaim decision for the competing Turn',
    Date.now() + 60_000,
    async () => {
      const refused = readCapacityRefusal(data, next.id);
      if (refused) return refused;
      const current = await operation('turn.read', { ...scope, turnId: next.id }, false);
      if (
        current.status === 'failed' &&
        /capacity|held Work Slot|qualified release proof/i.test(current.error?.message ?? '')
      )
        return current.error;
      if (
        current.status === 'failed' ||
        current.status === 'interrupted' ||
        current.status === 'cancelled'
      )
        throw Error(
          `Contender failed outside reclaim: ${JSON.stringify(current.error ?? current.status)}`
        );
      if (current.status === 'running' || current.status === 'completed')
        return { reason: 'started' };
    }
  );
  const after = readPlacement(data, original.incarnation);
  assert.equal(after?.targetEpoch, original.physicalEpoch);
  if (decision.reason === 'started') {
    report.reclaim = { status: 'fail', latch, decision, after, turnId: next.id };
    assert.ok(
      after.releaseProof,
      'Reclaim must record qualified release before starting the new Turn'
    );
    report.reclaim.status = 'pass';
    return;
  }
  assert.equal(after.releaseProof, null);
  assert.equal(after.attachedBinding, latch.attachedBinding);
  assert.equal(
    (await providerEvents(control)).filter((event) => event.stage === 'provider-create').length,
    1
  );
  report.reclaim = { status: 'fail', latch, decision, after, turnId: next.id };
  throw Error(
    'FENCE-RECLAIM: competing Turn refused while the original fenced latch still holds the slot'
  );
}

/** Terminate the exact App process at a fixture barrier and reopen Core on the same root. */
async function restartCore({ data, core, command, health, report }) {
  const boot = async () =>
    JSON.parse(await fs.readFile(path.join(data, 'server/runtime/nanocore.lock'), 'utf8')).bootId;
  const before = await boot();
  const pid = Number(
    await command('progress-app-pid-before', 'docker', [
      'inspect',
      '--format',
      '{{.State.Pid}}',
      'golden-path-app',
    ])
  );
  assert.ok(Number.isSafeInteger(pid) && pid > 1, 'The fixture must own one live App process');
  core.cut();
  process.kill(pid, 'SIGKILL');
  assert.equal(
    (await command('progress-app-exit', 'docker', ['wait', 'golden-path-app'])).trim(),
    '137'
  );
  await command('progress-core-start', 'docker', ['start', 'golden-path-app']);
  await health();
  const after = await boot();
  assert.ok(before && after);
  assert.notEqual(after, before, 'Core must boot in a fresh process');
  report.coreBoots = { before, after };
  core.afterRestart();
}

/** Run the N=1 cut and record each verdict, including a refused recovery before useful output. */
export async function runProgressWitness({
  root,
  evidence,
  secrets,
  command,
  install,
  operation,
  health,
  setReply,
  coldCreate = false,
}) {
  const control = path.join(root, 'progress-witness');
  const data = path.join(root, 'data');
  await fs.mkdir(control, { mode: 0o700 });
  const report = {
    scenario: coldCreate ? 'cold-create' : 'fence-reclaim',
    deliveries: [],
    providerCreate: { status: 'unreached' },
    consumption: { status: 'unreached' },
    usefulTurn: { status: 'unreached' },
    slotReuse: { status: 'unreached' },
    reclaim: { status: 'unreached' },
  };
  const core = await interceptCoreResults(report, coldCreate);
  let original;
  try {
    await install(control);
    const scope = await openThread(operation, 'Progress witness B');
    const reply = `PROGRESS ${randomUUID()}`;
    setReply(coldCreate ? reply : null);
    writeFileSync(path.join(control, 'arm-provider'), '');
    let admissionError;
    const admission = operation('turn.start', {
      ...scope,
      requestId: randomUUID(),
      input: 'Reply with the current progress witness marker.',
    }).catch((error) => {
      admissionError = error;
    });
    const preflightDeadline = Date.now() + 180_000;
    const gate = await observe('provider reply gate entry', preflightDeadline, async () => {
      if (admissionError) throw admissionError;
      if (report.interceptorError) throw Error(report.interceptorError);
      const events = await providerEvents(control);
      const refused = events.find((event) =>
        ['provider-create-refused', 'provider-observation-error'].includes(event.stage)
      );
      if (refused) throw Error(`OpenShell Create preflight: ${JSON.stringify(refused)}`);
      return events.find((event) => event.stage === 'provider-gate-entry');
    });
    report.gate = gate;
    original = readPlacement(data, gate.incarnation);
    assert.ok(original, 'Provider must have the same committed Core placement');
    assert.equal(original.physicalEpoch, gate.physicalEpoch);
    assert.equal(original.providerAddress, gate.providerAddress);
    assert.equal(original.providerNativeId, null);
    assert.equal(original.slots, 1, 'The RuntimeTarget must have capacity one');
    const turn = readAdmission(data, original.attemptId);
    assert.deepEqual({ workspaceId: turn?.workspaceId, threadId: turn?.threadId }, scope);
    assert.ok(turn.turnId);
    const before = readConsumption(data, scope.workspaceId, original);
    assert.equal(before.originalState, 'intent');
    assert.deepEqual(before.completed, [], 'No matching consumption may precede the cut');
    report.before = before;
    await fs.writeFile(path.join(control, 'release-provider'), '');
    const deadline = Math.min(preflightDeadline, before.originalDeadline);
    const receipt = await observe('original Create result from Host', deadline, () => {
      if (admissionError) throw admissionError;
      if (report.interceptorError) throw Error(report.interceptorError);
      return core.captured();
    });
    assert.equal(receipt.requestId, original.requestId);
    assert.equal(receipt.providerAddress, gate.providerAddress);
    assert.equal(receipt.providerNativeId, gate.providerNativeId);
    assert.equal(receipt.physicalEpoch, gate.physicalEpoch);
    const restart = () => restartCore({ data, core, command, health, report });
    if (!coldCreate) {
      await witnessFenceReclaim({
        data,
        control,
        original,
        turn,
        receipt,
        core,
        operation,
        report,
        restart,
        setReply,
      });
    } else {
      assert.deepEqual(readConsumption(data, scope.workspaceId, receipt), before);
      await restart();

      report.consumption = { status: 'fail' };
      const replayError = await observe('second original result and its ACK', deadline, () => {
        const last = report.deliveries.at(-1);
        if (last?.stage === 'consumer-refused')
          throw Error(`Create result HTTP ${last.status}: ${last.detail}`);
        if (report.interceptorError) throw Error(report.interceptorError);
        return last?.stage === 'replay-ack';
      }).then(
        () => undefined,
        (error) => error
      );
      try {
        report.consumption.after = readConsumption(data, scope.workspaceId, receipt);
      } catch (error) {
        if (!replayError) throw error;
        report.consumption.journalError = error.message;
      }
      if (replayError) throw replayError;
      const [cut, lost, replay] = report.deliveries;
      assert.equal(report.deliveries.length, 3, 'One cut and exactly two post-restart deliveries');
      assert.ok(cut.connectionGeneration < lost.connectionGeneration);
      assert.ok(lost.connectionGeneration < replay.connectionGeneration);
      const { after } = report.consumption;
      assert.equal(after.originalStep, before.originalStep);
      assert.equal(
        after.completed.length,
        1,
        'Expected exactly one durable linked successful consumption'
      );
      assert.equal(after.completed[0].receiptDigest, receipt.receiptDigest);
      assert.equal(
        readPlacement(data, original.incarnation)?.providerNativeId,
        receipt.providerNativeId
      );
      report.consumption.status = 'pass';

      report.usefulTurn = { status: 'fail' };
      const admitted = await admission;
      if (admitted) assert.equal(admitted.id, turn.turnId);
      report.usefulTurn = {
        status: 'pass',
        ...(await observeTurn(operation, { ...scope, turnId: turn.turnId }, reply, deadline)),
      };
      report.slotReuse = { status: 'fail' };
      report.slotReuse = await verifyRefill({ operation, data, original, control, reply });
    }
  } catch (error) {
    report.firstError = error.message;
  } finally {
    await fs.writeFile(path.join(control, 'release-provider'), '');
    await core.close();
    report.providerEvents = await providerEvents(control);
    if (report.gate) {
      const { incarnation, providerAddress } = report.gate;
      const count = report.providerEvents.filter(
        (event) =>
          event.stage === 'provider-create' &&
          event.incarnation === incarnation &&
          event.providerAddress === providerAddress
      ).length;
      report.providerCreate = {
        status: count === 1 ? 'pass' : 'fail',
        count,
        incarnation,
        providerAddress,
      };
      if (report.providerEvents.some((event) => event.stage === 'provider-gate-watchdog'))
        report.firstError ??= 'Provider reply gate watchdog opened before release';
      if (count !== 1) report.firstError ??= `Expected one provider Create, observed ${count}`;
    }
    await save(path.join(evidence, 'progress-witness.json'), report, secrets);
  }
  if (report.firstError) throw Error(report.firstError);
}
