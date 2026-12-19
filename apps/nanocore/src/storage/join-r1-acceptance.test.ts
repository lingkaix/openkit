/**
 * JOIN R1 acceptance, af061dca2 counterexamples A1–A4. Owners: lifecycle-contract
 * T1, participant_contract.admission/bind/disposal; JOIN rulings and ENG-HOST-OFF-LOOP-1212.
 * Seams to preserve (all calls pass through):
 * - Stock Native task peer, scheduler admission, attempt/recovery readers, release-refusal
 *   fence/reconcile and restart; observe actual commands at acceptNanoHostHarnessCommand.
 * - queueNanoHostHarnessOperation reserve ACK / publish entry / publish ACK; the peer
 *   stays asleep at the lost ACK. ControlStoreWorkerClient.journal captures the real
 *   delayed session report; Vault.reference-create supplies concurrent submissions.
 * - prepareLaunchForTurn exposes the initial plan. Workspace Thread, T1 and session
 *   originals, Native reservations and occupancy are read through fresh owner reads.
 *   Faults edit only committed test data, never the implementation or a decision result.
 * - Main node:fs.readFileSync (syncBuiltinESMExports) and an independent Worker clock.
 * Fixture and report-delay technique follow join-session-plan.test.ts (P1/P4/P6).
 */

import { isSealedTurnTerminal } from '@openkit/protocol';
import { expect, it, vi } from 'vitest';
import {
  localCoreJournalIntent,
  sandboxReleaseRefusalExecutionId,
} from '../runtime/core-journal-records.js';
import {
  listOpenSchedulerExecutionAttempts,
  listSchedulerExecutionAttemptsForTurn,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION,
  writeExecutionJournalIntent,
} from '../runtime/execution-journal.js';
import {
  currentAdmittedTestNanoHostStorage,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  createJoinFixture,
  digest,
  threadId,
  workspaceId,
} from '../test-support/join-r1-acceptance.js';
import {
  recordTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { arm, observe, within } from './core-write-witness-journal.fixture.js';
import { openWorkspaceDb } from './db.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';

// These fault cases inspect damaged bindings that cannot pass normal continuity validation.
async function fixture() {
  const f = await createJoinFixture();
  const { coreDb, read } = f;
  const binding = () =>
    read(
      ({ sqlite }) =>
        JSON.parse(
          sqlite
            .prepare('SELECT record_json FROM control_threads WHERE id=?')
            .pluck()
            .get(threadId) as string
        ).threadBinding
    );
  const live = (attemptId: string) =>
    readTestEvidence(coreDb, (db) =>
      db
        .prepare(
          "SELECT participant_id,state,turn_occupied FROM sandbox_participants WHERE attempt_id=? AND state IN ('claimed','closing')"
        )
        .all(attemptId)
    );
  return { ...f, binding, live };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

it('A1: release refusal leaves a terminal Turn or an explicitly owned durable refusal, never an orphan', async () => {
  const f = await fixture();
  const r = await f.publish('refused');
  const attempt = () => requireSchedulerExecutionAttempt(f.coreDb, r.attemptId);
  const owner = currentAdmittedTestNanoHostStorage(f.coreDb)!.owner;
  let fence: string | undefined;
  // Model a retained refusal order (as in worker-first-release-faults), not a new poll.
  // Keep the peer asleep until the real fence, drain, Delete and Workspace handoff finish.
  f.queued(async () => {
    const t = await owner.readRuntimeTarget('target_local');
    if (t.state !== 'ready' || !t.value?.physicalEpoch) throw new Error('Missing Host readiness.');
    const { targetId, physicalEpoch } = t.value;
    const bindingRef = attempt().bindingRef!;
    const runtimeId = f.history(r).reservation.incarnationId;
    const executionId = sandboxReleaseRefusalExecutionId(targetId, physicalEpoch!, bindingRef);
    const requestId = executionId.slice('sandbox-release-refusal:'.length);
    const intent = localCoreJournalIntent({
      definitionVersion: CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION,
      executionId,
      stepId: 'fence',
      workId: bindingRef,
      fingerprint: requestId,
      kind: 'fence',
      actorId: 'nanohost-release-refusal',
      inputRefs: [],
      authorityRefs: [runtimeId],
      carriage: { operation: 'sandbox.release-refusal', requestId, sequence: null, bindingRef },
      timestamp: new Date().toISOString(),
    });
    f.coreDb.sqlite.transaction(() => {
      writeExecutionJournalIntent(f.coreDb, {
        ...intent,
        control: {
          ...intent.control,
          attemptId: r.attemptId,
          target: { backendKind: 'openshell', targetId, allocationRef: bindingRef },
          physicalFenceRefs: [physicalEpoch!],
        },
      });
      expect(attempt()).toMatchObject({ phase: 'open', deadline: null });
      markSchedulerExecutionAttemptClosing(f.coreDb, {
        attemptId: r.attemptId,
        cause: 'sandbox-release-refusal',
        requireUnsubmitted: true,
      });
    })();

    expect(await owner.releaseRefusal.reconcile()).toHaveLength(1);
    await f.native.runtime.executionReconciler.runOnce();
    fence = executionId;
    throw new Error('Lost publication ACK at retained refusal.');
  });
  await expect(f.start(r)).rejects.toThrow();
  expect(fence).toBeDefined();
  const predecessor = attempt();
  expect(predecessor).toMatchObject({
    phase: 'closed',
    terminalCause: 'sandbox-release-refusal',
    launchId: r.launchId,
    fenceRef: fence,
  });
  expect(f.wires).toEqual([]);
  const prior = f.history(r);
  await f.restart();
  const peer = await f.newPeer();
  try {
    // A release owner may have settled the original Turn already.
    if (!isSealedTurnTerminal(f.store.getTurnById(r.entry.turnId).status)) {
      // A draining Sandbox still occupies one Host slot on this cut. Give the successor
      // independent capacity instead of accepting capacity-saturated as an identity decision.
      const t = await recordTestNativeRuntimeTarget(f.coreDb);
      const { deploymentId, identityId, targetId, physicalEpoch } = t;
      const { connectionGeneration } = await transitionTestNativeRuntimeTarget(f.coreDb, {
        kind: 'allocate',
        deploymentId,
        identityId,
        targetId,
        observedAt: new Date().toISOString(),
      });
      const re = await transitionTestNativeRuntimeTarget(f.coreDb, {
        kind: 'ready',
        connectionGeneration,
        deploymentId,
        identityId,
        targetId,
        physicalEpoch: physicalEpoch!,
        ready: true,
        predecessorFenced: true,
        freshEmpty: true,
        receiptStoreId: 'b'.repeat(64),
        observedAt: new Date().toISOString(),
        slotCount: 2,
      });

      expect(re.slotCount).toBe(2);
      const launchId = testEntityId('launch', 'new-release');
      const attemptId = testEntityId('attempt', 'new-release');
      const accept = peer.runtime.acceptNanoHostHarnessCommand;
      vi.spyOn(peer.runtime, 'acceptNanoHostHarnessCommand').mockImplementation(async (request) => {
        const actual = await accept(request);
        if (actual)
          f.wires.push({
            operation: actual.operation,
            launchId: actual.body.launchId,
            resume: actual.body.resume,
          });
        return actual;
      });
      // An admission error is not the oracle. Inspect the durable result even on refusal.
      const accepted = await peer
        .admitTurn(r.entry, { attemptId, launchId, candidateLaunchId: launchId })
        .catch(() => null);
      if (accepted) await accepted.complete();
    }
    const { turnId, queueEntryId } = r.entry;
    const turn = f.store.getTurnById(turnId);
    const attempts = listSchedulerExecutionAttemptsForTurn(f.coreDb, r.entry);
    const owners = listOpenSchedulerExecutionAttempts(f.coreDb).filter(
      (a) =>
        a.workspaceId === workspaceId &&
        a.threadId === threadId &&
        a.turnId === turnId &&
        a.queueEntryId === queueEntryId &&
        a.phase === 'closing' &&
        !!a.terminalCause
    );
    const sent = f.wires.filter(
      (w) => w.operation === 'session.open' || w.operation === 'turn.start'
    );
    const occupied = readTestEvidence(f.coreDb, (db) =>
      db
        .prepare(
          'SELECT participant_id FROM sandbox_participants WHERE turn_id=? AND turn_occupied=1'
        )
        .all(turnId)
    );
    console.info('A1 release', {
      status: turn.status,
      attempts: attempts.map((a) => [a.phase, a.terminalCause]),
      recoveryOwners: owners.length,
      sends: sent.map((w) => w.operation),
      occupied: occupied.length,
    });
    expect(f.history(r)).toEqual(prior);
    expect(attempt()).toEqual(predecessor);
    for (const a of attempts) {
      if (a.attemptId !== r.attemptId && a.launchId) expect(a.launchId).not.toBe(r.launchId);
    }
    for (const operation of ['session.open', 'turn.start']) {
      const deliveries = sent.filter((w) => w.operation === operation);
      expect(deliveries.length).toBeLessThanOrEqual(1);
      for (const w of deliveries) {
        expect(w.launchId).not.toBe(r.launchId);
        expect(attempts.some((a) => a.launchId === w.launchId)).toBe(true);
      }
    }
    expect(occupied).toEqual([]);
    // No start means no new physical place may survive the refusal.
    if (!sent.length)
      for (const a of attempts)
        if (a.attemptId !== r.attemptId) expect(f.live(a.attemptId)).toEqual([]);
    if (!isSealedTurnTerminal(turn.status)) {
      expect(turn.status).not.toBe('pending');
      expect(sent).toEqual([]);
      expect(
        owners,
        'Nonterminal original Turn has no durable refusal owned by scheduler recovery'
      ).toHaveLength(1);
    }
  } finally {
    await peer.restore();
  }
});

function admissions(f: Fixture, turnId: string) {
  return f.read(({ sqlite }) =>
    sqlite
      .prepare(
        "SELECT original_key FROM lifecycle_original_commits WHERE owner_module='History' AND object_name='Turn' AND edge_id='T1' AND request_id=?"
      )
      .all(turnId)
  );
}

it('A2: no report permits fresh; losing both binding pointers to a committed current report must refuse', async () => {
  const f = await fixture();
  const prepare = vi.spyOn(f.native.executor, 'prepareLaunchForTurn');
  const { r, h } = await f.first();
  const initial = await prepare.mock.results[0]!.value;
  prepare.mockRestore();
  expect(initial.sessionPlan).toMatchObject({ mode: 'fresh', reason: 'no_prior_report' });
  expect(h.reservation.requestedSession).toBeNull();
  f.changeImage();
  const next = await f.publish('lost-pair');
  const db = openWorkspaceDb(f.root, workspaceId);
  try {
    expect(
      db.sqlite
        .prepare(
          "UPDATE control_threads SET record_json=json_remove(json_set(record_json,'$.threadBinding.sessionRef',NULL),'$.threadBinding.priorRunReport'),revision=revision+1 WHERE id=?"
        )
        .run(threadId).changes
    ).toBe(1);
    expect(
      readDurableOriginalCommitByKey(db.sqlite, `turn-session-report:${r.attemptId}`)
        ?.committedState
    ).toBe('SessionReported');
  } finally {
    db.sqlite.close();
  }
  const damaged = f.binding();
  expect(damaged).toMatchObject({ currentRun: r.attemptId, sessionRef: null });
  expect(damaged).not.toHaveProperty('priorRunReport');
  const refused = await f.start(next).then(
    () => false,
    () => true
  );
  const sent = f.wires.filter(
    (w) => w.operation === 'session.open' || w.operation === 'turn.start'
  );
  const runs = admissions(f, next.entry.turnId);
  console.info('A2 current report retained', {
    control: initial.sessionPlan.reason,
    refused,
    opens: sent
      .filter((w) => w.operation === 'session.open')
      .map((w) => (w.resume === null ? 'fresh' : 'resume')),
    T1: runs.length,
  });
  expect.soft(refused, 'Contradictory evidence was accepted').toBe(true);
  expect.soft(sent, 'No new session or run on broken evidence').toEqual([]);
  expect.soft(f.nativeRun(next.attemptId) === null, 'No new participant reservation').toBe(true);
  expect(runs, 'No new T1').toEqual([]);
});

async function delayFirstReport(f: Fixture) {
  const late = await f.publish('late');
  const client = getControlStoreWorkerClient();
  const journal = client.journal.bind(client);
  let report: Parameters<typeof journal> | undefined;
  let original: unknown;
  let revision = 0;
  const spy = vi.spyOn(client, 'journal').mockImplementation(async (...args) => {
    if (
      !report &&
      args[1].kind === 'record-sandbox-turn-session' &&
      args[1].reservation.attemptId === late.attemptId
    ) {
      report = args;
      original = f.binding();
      revision = f.read(
        ({ sqlite }) =>
          sqlite
            .prepare('SELECT revision FROM control_threads WHERE id=?')
            .pluck()
            .get(threadId) as number
      );
    }
    return journal(...args);
  });
  const h = await f.start(late);
  spy.mockRestore();
  expect(report).toBeDefined();
  expect(f.proof()).toMatchObject({ runId: late.attemptId, nativeHandleDigest: digest });
  // Retire this resident by giving the only physical slot to an independent Thread.
  // Otherwise continuity handoff republishes the missing report before the intended pause.
  const other = await f.store.createThread(workspaceId, 'Independent JOIN');
  f.changeImage();
  const unrelated = await f.publish('unrelated', undefined, other.id);
  await f.start(unrelated);
  expect(
    f.wires.some((w) => w.operation === 'session.close' && w.launchId === h.launch.launchId)
  ).toBe(true);
  // Fault injection: remove just this report's atomic Workspace delta. Preserve the
  // genuine T1 and the complete Native receipt. No invented launch, binding or digest.
  // The conditional write refuses to overwrite any subsequent Thread revision.
  const db = openWorkspaceDb(f.root, workspaceId);
  try {
    db.sqlite.transaction(() => {
      expect(
        db.sqlite
          .prepare('DELETE FROM lifecycle_original_commits WHERE original_key IN (?,?)')
          .run(
            `turn-session-report:${late.attemptId}`,
            `thread-binding:${threadId}:${revision + 1}`
          ).changes
      ).toBe(2);
      expect(
        db.sqlite
          .prepare(
            "UPDATE control_threads SET record_json=json_set(record_json,'$.threadBinding',json(?)),revision=revision-1 WHERE id=? AND revision=?"
          )
          .run(JSON.stringify(original), threadId, revision + 1).changes
      ).toBe(1);
    })();
  } finally {
    db.sqlite.close();
  }
  expect(f.proof()).toBeNull();
  f.originalImage();
  f.wires.length = 0;
  return { late, reportLate: () => client.journal(...report!) };
}

it('A3: a normal late report after T1 proceeds, but losing currentRun between reserve and T1 must abort and reclaim', async () => {
  const f = await fixture();
  const { late, reportLate } = await delayFirstReport(f);
  const control = await f.publish('late-control');
  let delivered = false;
  f.at(async (point) => {
    if (point !== 'publish' || delivered) return;
    expect(f.binding().currentRun).toBe(control.attemptId);
    await reportLate();
    delivered = true;
  });
  await f.start(control);
  expect(delivered).toBe(true);
  expect(
    f.read(
      ({ sqlite }) =>
        readDurableOriginalCommitByKey(sqlite, `turn-session-report:${late.attemptId}`)
          ?.committedState
    )
  ).toBe('SessionReported');
  expect(f.proof()?.runId).toBe(control.attemptId);
  expect(f.wires.filter((w) => w.operation === 'turn.start')).toHaveLength(1);
  f.wires.length = 0;
  f.changeImage();
  const next = await f.publish('lost-current-run');
  let injected = false;
  f.at((point) => {
    if (point !== 'T1' || injected) return;
    expect(f.nativeRun(next.attemptId)).toMatchObject({
      kind: 'join',
      sourceReportRunId: control.attemptId,
    });
    expect(f.live(next.attemptId)).toHaveLength(1);
    expect(admissions(f, next.entry.turnId)).toEqual([]);
    const db = openWorkspaceDb(f.root, workspaceId);
    try {
      const readRevision = () =>
        db.sqlite.prepare('SELECT revision FROM control_threads WHERE id=?').pluck().get(threadId);
      const revision = readRevision();
      expect(f.binding().currentRun).toBe(control.attemptId);
      expect(
        db.sqlite
          .prepare(
            "UPDATE control_threads SET record_json=json_remove(record_json,'$.threadBinding.currentRun') WHERE id=?"
          )
          .run(threadId).changes
      ).toBe(1);
      expect(readRevision()).toBe(revision);
      const damaged = f.binding();
      expect(damaged).not.toHaveProperty('currentRun');
      expect(damaged.priorRunReport.runId).toBe(control.attemptId);
      injected = true;
    } finally {
      db.sqlite.close();
    }
  });
  const refused = await f.start(next).then(
    () => false,
    () => true
  );
  expect(injected, 'Reached committed reserve before T1').toBe(true);
  const sent = f.wires.filter(
    (w) => w.operation === 'session.open' || w.operation === 'turn.start'
  );
  const runs = admissions(f, next.entry.turnId);
  const live = f.live(next.attemptId);
  console.info('A3 same revision, missing currentRun', {
    lateReportControl: delivered,
    refused,
    sends: sent.map((w) => w.operation),
    T1: runs.length,
    live: live.length,
  });
  expect.soft(refused, 'T1 must reject the damaged basis').toBe(true);
  expect.soft(sent, 'Unsent reservation must never publish').toEqual([]);
  expect.soft(runs, 'No T1 after evidence loss').toEqual([]);
  expect(live, 'Unsent JOIN must release its claim').toEqual([]);
}, 60000);

it('A4 sibling: successor launch waits for the prior session report during Vault load', async () => {
  const f = await fixture();
  const client = getControlStoreWorkerClient();
  const saved = vi.spyOn(client, 'journal');
  await f.first();
  const report = saved.mock.calls.find(([, value]) => value.kind === 'record-sandbox-turn-session');
  saved.mockRestore();
  if (!report) throw new Error('Initial Turn did not publish its session.');
  f.changeImage();
  const next = await f.publish('overlapping-report');
  const owner = currentAdmittedTestNanoHostStorage(f.coreDb)!.owner;
  const inspect = owner.admitRetirementInspection.bind(owner);
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const probe = vi
    .spyOn(owner, 'admitRetirementInspection')
    .mockImplementationOnce(async (input) => {
      reached.resolve();
      await go.promise;
      return inspect(input);
    });
  const launch = observe(f.start(next));
  try {
    await within(reached.promise, 15000);
    // Replay the actual preceding report. Its journal call takes the Core hold.
    const pause = arm((s) => s.pauseWorkerAt('before-dequeue', { operation: 'journal' }));
    const original = observe(client.journal(...report));
    const overlap = async () => {
      try {
        const event = await within(pause.reached, 8000);
        expect(event.operation).toBe('journal');
        const vault = observe(
          client.vault(f.coreDb, 'reference-create', {
            referenceId: testEntityId('vault', 'overlapping-report'),
            ownerScope: 'workspace',
            workspaceId,
            displayName: 'JOIN control-loop load',
            secretKind: 'github-token',
            backendKind: 'encrypted-file',
            backendLocator: 'synthetic-join-overlap',
          })
        );
        go.resolve();
        // Allow an immediate busy rejection to propagate while the report remains paused.
        const early = await Promise.race([
          observe(probe.mock.results[0]!.value),
          new Promise<null>((resolve) => setImmediate(() => resolve(null))),
        ]);
        return { early, vault };
      } finally {
        pause.release();
        pause.disarm();
      }
    };
    const { early, vault } = await overlap();
    const [replayed, written, launched] = await Promise.all([original, vault, launch]);
    expect(probe).toHaveBeenCalled();
    expect(replayed.ok).toBe(true);
    expect(written.ok).toBe(true);
    expect.soft(early).toBeNull();
    if (!launched.ok) throw launched.error;
    expect(launched.value.reservation.attemptId).toBe(next.attemptId);
  } finally {
    go.resolve();
    probe.mockRestore();
  }
}, 45000);
