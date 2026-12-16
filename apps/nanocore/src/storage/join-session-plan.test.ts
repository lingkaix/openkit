import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  localCoreJournalIntent,
  sandboxReleaseRefusalExecutionId,
} from '../runtime/core-journal-records.js';
import {
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION,
  writeExecutionJournalIntent,
} from '../runtime/execution-journal.js';
import { readConsumedIdleDelete } from '../runtime/execution-reconciler.js';
import * as harness from '../runtime/nanohost-harness.js';
import {
  getWorkerBackendSession,
  readNanoHostCreatorForSession,
} from '../runtime/worker-backend-session-records.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import {
  currentAdmittedTestNanoHostStorage,
  readTestEvidence,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  controlWorkerReply,
  controlWorkerRequest,
} from '../test-support/control-native-transport.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { prepareSandboxFixtureWorker, sandboxFixture } from '../test-support/sandbox-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, openWorkspaceReadDb } from './db.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';
import { applyMigrations } from './migrate.js';
import {
  readParticipantRunReservation,
  readSandboxTurnSession,
} from './sandbox-turn-admission-reads.js';
import { readOriginalTurnRun } from './turn-launch-records.js';
import { readThreadResumeProof } from './work-turn-admission-read.js';

// T1 must compare one frozen session decision. Only the peer, the timing of delivery
// and damage to already-committed evidence are controlled; each launch uses the scheduler.
type Pause = 'prepare' | 'reserve' | 'T1' | 'publish';
const digest = 'a'.repeat(64);
const workspaceId = DEMO_WORKSPACE_ID;
const threadId = DEMO_THREAD_ID;
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'join-session-plan-'));
  const coreDb = openCoreDb(root);
  let stop: (() => Promise<unknown>) | undefined;
  onTestFinished(async () => {
    await stop?.();
    vi.restoreAllMocks();
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });

  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'user', id: userId } as const;
  const manifest = (agentId: string, image: string) =>
    createTestAgentSetup({
      agentId,
      imageRef: `sha256:${image.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
  const manifestV1 = manifest('agent_original', 'a');
  const manifestV2 = manifest('agent_original', 'b');
  const other = manifest('agent_other', 'a');
  for (const entry of [manifestV1, manifestV2, other])
    await admitTestNativeEnvironmentForRoot(coreDb, entry);
  const store = await createDemoStore({ dataRoot: root, knowledge: [] });
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  let activeManifest = manifestV1;
  const snapshotConfig = () =>
    createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(root),
      dataRoot: root,
      agentManifests: [activeManifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'JOIN test',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
  let afterPublish: (() => Promise<void>) | undefined;
  let pause: ((point: Pause) => void | Promise<void>) | undefined;
  const queue = harness.queueNanoHostHarnessOperation;
  // Install before the stock peer subscribes. Pass through both the Native writer and the peer.
  vi.spyOn(harness, 'queueNanoHostHarnessOperation').mockImplementation(async (...args) => {
    const phase = args[1].runAdmission?.phase;
    if (phase === 'reserve') await pause?.('reserve');
    if (phase === 'publish') await pause?.('publish');
    const sequence = await queue(...args);
    if (phase === 'reserve') await pause?.('T1');
    if (phase === 'publish' && afterPublish) {
      const act = afterPublish;
      afterPublish = undefined;
      await act();
    }
    return sequence;
  });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: snapshotConfig,
  });
  stop = () => native.restore();
  const backend = native.executor.executionBackend as WorkerGovernanceBackend;
  const prepare = backend.prepareLaunch.bind(backend);
  vi.spyOn(backend, 'prepareLaunch').mockImplementation(async (...args) => {
    await pause?.('prepare');
    return prepare(...args);
  });
  const wires: Array<{
    operation: string;
    launchId: unknown;
    resume: unknown;
    binding: unknown;
    threadId: unknown;
    workspaceId: unknown;
    adapter: unknown;
  }> = [];
  const receive = native.runtime.acceptNanoHostHarnessCommand;
  vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand').mockImplementation(async (request) => {
    const actual = await receive(request);
    if (actual)
      wires.push({
        operation: actual.operation,
        launchId: actual.body.launchId,
        resume: actual.body.resume,
        binding: actual.body.harnessHandleId,
        threadId: actual.body.threadId,
        workspaceId: actual.body.workspaceId,
        adapter: actual.body.adapterId,
      });
    return actual;
  });
  const read = <T>(fn: (db: ReturnType<typeof openWorkspaceReadDb>) => T) => {
    const db = openWorkspaceReadDb(root, workspaceId);
    try {
      return fn(db);
    } finally {
      db.sqlite.close();
    }
  };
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
  const proof = () => read((db) => readThreadResumeProof(db.sqlite, workspaceId, threadId));
  const nativeRun = (attemptId: string) =>
    readTestEvidence(coreDb, (db) => readParticipantRunReservation(db, attemptId));
  const live = (attemptId: string) =>
    readTestEvidence(coreDb, (db) =>
      db
        .prepare(
          "SELECT participant_id,state,turn_occupied FROM sandbox_participants WHERE attempt_id=? AND state IN ('claimed','closing')"
        )
        .all(attemptId)
    );

  const publish = async (label: string, agentId = activeManifest.id, threadId = DEMO_THREAD_ID) => {
    const text = `Ordinary ${label} Turn in the same Thread.`;
    const requestId = testEntityId('tu', `plan-${label}-request`).slice(3);
    const { turn } = await createNativeCommandTurn(
      store,
      { requestId, agentId },
      workspaceId,
      threadId,
      text,
      actor,
      undefined,
      { status: 'pending', executorKind: 'worker' }
    );
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      requestId,
      queueEntryId: `plan-${label}`,
      requestedAgentId: agentId,
      workspaceId,
      threadId,
      turnId: turn.id,
      text,
      triggerActor: actor,
    });
    return {
      entry,
      attemptId: testEntityId('attempt', `plan-${label}`),
      launchId: testEntityId('launch', `plan-${label}`),
    };
  };
  type Run = Awaited<ReturnType<typeof publish>>;
  const history = (r: Run) =>
    read(({ sqlite }) =>
      readOriginalTurnRun(sqlite, workspaceId, r.entry.threadId, r.entry.turnId, r.attemptId)
    );
  const start = async (r: Run, expectedLaunch = r.launchId) => {
    const accepted = await native.admitTurn(r.entry, {
      attemptId: r.attemptId,
      candidateLaunchId: r.launchId,
      launchId: expectedLaunch,
    });
    await accepted.complete();
    return history(r);
  };
  const first = async () => {
    const r = await publish('first');
    const h = await start(r);
    expect(proof()).toMatchObject({
      runId: r.attemptId,
      launchId: r.launchId,
      nativeHandleDigest: digest,
    });
    wires.length = 0;
    return { r, h };
  };

  return {
    root,
    coreDb,
    store,
    native,
    newPeer: () =>
      createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig: snapshotConfig }),
    publish,
    history,
    start,
    first,
    wires,
    proof,
    binding,
    nativeRun,
    live,
    read,
    originalImage() {
      activeManifest = manifestV1;
    },
    changeAgent() {
      activeManifest = other;
    },
    changeImage() {
      activeManifest = manifestV2;
    },
    queued(fn: typeof afterPublish) {
      afterPublish = fn;
    },
    at(fn: typeof pause) {
      pause = fn;
    },
    async restart() {
      await stop?.();
      stop = undefined;
      await shutdownControlStoreWorkerClient();
      await reopenAdmittedTestNanoHost(coreDb);
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function delayReport(f: Fixture, change: 'fresh' | 'same-launch' | 'same-digest') {
  const source = change === 'fresh' ? undefined : await f.first();
  if (change === 'same-digest') f.changeImage();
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
  const h = await f.start(late, change === 'same-launch' ? source!.r.launchId : late.launchId);
  spy.mockRestore();
  expect(report).toBeDefined();
  expect(f.proof()).toMatchObject({ runId: late.attemptId, nativeHandleDigest: digest });
  if (change === 'same-launch') {
    expect(h.reservation.kind).toBe('bind');
    expect(h.participantId).toBe(source!.h.participantId);
    expect(h.launch.launchId).toBe(source!.r.launchId);
  } else if (change === 'same-digest') {
    expect(h.launch.launchId).not.toBe(source!.r.launchId);
    expect(h.participantId).not.toBe(source!.h.participantId);
  }
  // Retire this resident by giving the only physical slot to an independent Thread.
  // Otherwise continuity handoff republishes the missing report before the intended pause.
  const other = await f.store.createThread(workspaceId, 'Independent JOIN');
  if (change === 'same-digest') f.originalImage();
  else f.changeImage();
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
  expect(f.proof()?.runId).toBe(source?.r.attemptId);
  f.wires.length = 0;
  return { source, late, reportLate: () => client.journal(...report!) };
}
// Discover the original report by value without naming a proposed plan codec.
// A digest cannot distinguish two runs, even when launch and member also match.
function recoverOpen(f: Fixture, run: Awaited<ReturnType<Fixture['publish']>>) {
  const original = f.history(run);
  const native = f.nativeRun(run.attemptId)!;
  expect(native).toMatchObject({ ...original.reservation, participantId: original.participantId });
  const references = new Set<string>();
  function visit(value: unknown) {
    if (typeof value === 'string') references.add(value.replace(/^turn-session-report:/, ''));
    else if (value && typeof value === 'object')
      for (const item of Object.values(value)) visit(item);
  }
  visit(original);
  visit(native);
  references.delete(run.attemptId);
  return f.read(({ sqlite }) => {
    const sources = [...references].flatMap((id) => {
      const report = readDurableOriginalCommitByKey(sqlite, `turn-session-report:${id}`);
      if (!report) return [];
      const prior = readOriginalTurnRun(sqlite, workspaceId, threadId, report.requestId!, id);
      expect(report.committedState).toBe('SessionReported');
      const fact = JSON.parse(report.intentJson);
      expect(fact).toMatchObject({
        ...prior.launch,
        runId: id,
        participantId: prior.participantId,
        sessionRef: original.reservation.requestedSession,
      });
      return [
        {
          id,
          launch: prior.launch,
          resume: { locator: prior.launch.launchId, digest: fact.sessionRef.slice(7) },
        },
      ];
    });
    expect(
      sources,
      'Cold JOIN must identify the exact reporting run without the mutable Thread'
    ).toHaveLength(1);
    const source = sources[0]!;
    return {
      source,
      command: {
        operation: 'session.open',
        workspaceId: native.workspaceId,
        threadId: native.threadId,
        adapter: native.harnessKind,
        binding: native.bindingId,
        launchId: original.launch.launchId,
        resume: source.resume,
      },
    };
  });
}

async function race(point: Pause, change: Parameters<typeof delayReport>[1]) {
  const f = await fixture();
  const { source, late, reportLate } = await delayReport(f, change);
  const r = await f.publish('racing');
  let injected = false;
  let prior: unknown;
  let after: unknown;
  let observed: string | undefined;
  f.at(async (p) => {
    if (injected || p !== point) return;
    observed = f.proof()?.runId;
    prior = f.nativeRun(r.attemptId);
    await reportLate();
    after = f.binding();
    injected = true;
  });
  const outcome = await f.start(r).then(
    () => null,
    (e: unknown) => e
  );
  expect(injected, String(outcome)).toBe(true);
  expect(observed).toBe(source?.r.attemptId);
  expect(prior != null).toBe(point === 'T1' || point === 'publish');
  const report = f.read(({ sqlite }) =>
    readDurableOriginalCommitByKey(sqlite, `turn-session-report:${late.attemptId}`)
  );
  expect(report?.committedState).toBe('SessionReported');
  if (point !== 'publish') {
    expect(after).toMatchObject({ priorRunReport: { runId: late.attemptId } });
    expect.soft(outcome).toBeInstanceOf(Error);
    expect
      .soft(f.wires.filter((c) => ['session.open', 'turn.start'].includes(c.operation)))
      .toEqual([]);
    expect
      .soft(
        f.read(({ sqlite }) =>
          sqlite
            .prepare(
              "SELECT count(*) FROM lifecycle_original_commits WHERE owner_module='History' AND object_name='Turn' AND edge_id='T1' AND request_id=?"
            )
            .pluck()
            .get(r.entry.turnId)
        )
      )
      .toBe(0);
    if (point === 'prepare') expect.soft(f.nativeRun(r.attemptId)).toBeNull();
    // Reservation can precede the losing CAS; a never-sent run must not retain a live claim.
    expect(f.live(r.attemptId)).toEqual([]);
    return;
  }
  expect(outcome).toBeNull();
  const history = f.history(r);
  expect(after).toMatchObject({ currentRun: r.attemptId });
  expect(after).not.toMatchObject({ priorRunReport: { runId: late.attemptId } });
  const opens = f.wires.filter((c) => c.operation === 'session.open');
  expect(opens).toMatchObject([
    { launchId: r.launchId, resume: source ? { locator: source.r.launchId, digest } : null },
  ]);
  expect(f.wires.filter((c) => c.operation === 'turn.start')).toHaveLength(1);
  expect(f.proof()?.runId).toBe(r.attemptId);
  expect(history.launch.launchId).toBe(r.launchId);
  if (!source) throw new Error('A resumed JOIN needs a reporting run.');
  expect(history.reservation.requestedSession).toBe(`sha256:${digest}`);
  const advance = await f.publish('advance');
  await f.start(advance, r.launchId);
  expect(f.proof()?.runId).toBe(advance.attemptId);
  await f.restart();
  const recovered = recoverOpen(f, r);
  expect(recovered.source).toMatchObject({ id: source.r.attemptId, launch: source.h.launch });
  expect(recovered.command).toEqual(opens[0]);
}
// The stock resident-replacement tests also cover the two existing prepare refusals.
it('P1: same member and digest, different reporting run before prepare', () =>
  race('prepare', 'same-launch'));
it.each(['fresh', 'same-digest', 'same-launch'] as const)(
  'P1: %s report between snapshot and reserve',
  (change) => race('reserve', change)
);
it.each(['fresh', 'same-digest', 'same-launch'] as const)(
  'P1: %s report after reserve before T1',
  (change) => race('T1', change)
);
it.each(['same-digest', 'same-launch'] as const)(
  'P1: %s report after T1 before publish cannot change the restart command',
  (change) => race('publish', change)
);
it.each(['fresh', 'resume'] as const)(
  'P2: a closed ID cannot be reused by a new %s JOIN',
  async (mode) => {
    const f = await fixture();
    const { r, h } = await f.first();
    f.changeImage();
    const mid = await f.publish('replacement');
    await f.start(mid);
    expect(f.wires.filter((w) => w.operation === 'session.close')).toMatchObject([
      { launchId: r.launchId },
    ]);
    expect(f.wires.filter((w) => w.operation === 'session.open')).toMatchObject([
      { launchId: mid.launchId, resume: { locator: r.launchId, digest } },
    ]);
    expect(f.proof()?.runId).toBe(mid.attemptId);
    f.wires.length = 0;
    if (mode === 'fresh') f.changeAgent();
    else f.originalImage();
    const next = { ...(await f.publish('replay')), launchId: r.launchId };
    const effects = f.native.effects.length;
    const failure = await f.start(next).then(
      () => null,
      (e: unknown) => e
    );
    expect.soft(String(failure)).toMatch(/participant run reservation/i);
    expect
      .soft(
        f.native.effects
          .slice(effects)
          .map((e) => e.kind)
          .filter((k) => ['sandbox.create', 'reference.import', 'file.import'].includes(k))
      )
      .toEqual([]);
    expect.soft(f.nativeRun(next.attemptId)).toBeNull();
    expect
      .soft(f.wires.filter((w) => w.operation === 'session.open' || w.operation === 'turn.start'))
      .toEqual([]);
    expect(f.history(r)).toEqual(h);
  }
);
it('P3: a priorRunReport without its session reference cannot BIND', async () => {
  const f = await fixture();
  const { r, h } = await f.first();
  const db = openWorkspaceDb(f.root, workspaceId);
  try {
    expect(
      db.sqlite
        .prepare(
          "UPDATE control_threads SET record_json=json_set(record_json,'$.threadBinding.sessionRef',NULL) WHERE id=?"
        )
        .run(threadId).changes
    ).toBe(1);
  } finally {
    db.sqlite.close();
  }
  expect(f.binding()).toMatchObject({ sessionRef: null, priorRunReport: { runId: r.attemptId } });
  const next = await f.publish('broken');
  const failure = await f.start(next, r.launchId).then(
    () => null,
    (e: unknown) => e
  );
  expect.soft(failure).toBeInstanceOf(Error);
  expect.soft(f.nativeRun(next.attemptId)).toBeNull();
  expect(
    f.wires.filter((w) => w.operation === 'session.open' || w.operation === 'turn.start')
  ).toEqual([]);
  expect(f.history(r)).toEqual(h);
});
it('P3: Agent change opens fresh and clears the previous session at T1', async () => {
  const f = await fixture();
  await f.first();
  f.changeAgent();
  const r = await f.publish('other');
  let binding: unknown;
  f.at((p) => {
    if (p === 'publish') binding = f.binding();
  });
  const h = await f.start(r);
  expect(f.wires.filter((w) => w.operation === 'session.open')).toMatchObject([
    { launchId: r.launchId, resume: null },
  ]);
  expect.soft(h.reservation.requestedSession).toBeNull();
  expect.soft(binding).toMatchObject({ currentRun: r.attemptId, sessionRef: null });
  expect(binding).not.toHaveProperty('priorRunReport');
});
it('P3: BIND requires the reporting member as well as its digest', async () => {
  const f = await fixture();
  const { r, h } = await f.first();
  const valid = await f.publish('same');
  const bound = await f.start(valid, r.launchId);
  expect(bound.participantId).toBe(h.participantId);
  expect(bound.reservation.kind).toBe('bind');
  expect(bound.reservation.requestedSession).toBe(`sha256:${digest}`);
  expect(f.wires.map((c) => c.operation)).not.toContain('session.open');
  expect(f.wires.map((c) => c.operation)).toContain('session.inspect');
  f.wires.length = 0;
  const prior = f.binding();
  // A second real JOIN resumes the same digest under a different member.
  f.changeImage();
  const mid = await f.publish('other-member');
  const latest = await f.start(mid);
  expect(latest.participantId).not.toBe(bound.participantId);
  expect(f.wires.filter((w) => w.operation === 'session.open')).toMatchObject([
    { launchId: mid.launchId, resume: { locator: r.launchId, digest } },
  ]);
  f.wires.length = 0;
  // Restore the genuine older member's binding without changing the live occupant.
  const db = openWorkspaceDb(f.root, workspaceId);
  try {
    expect(
      db.sqlite
        .prepare(
          "UPDATE control_threads SET record_json=json_set(record_json,'$.threadBinding',json(?)),revision=revision+1 WHERE id=?"
        )
        .run(JSON.stringify(prior), threadId).changes
    ).toBe(1);
  } finally {
    db.sqlite.close();
  }
  expect(f.proof()).toMatchObject({ runId: valid.attemptId, nativeHandleDigest: digest });
  const next = await f.publish('bad-bind');
  const failure = await f.start(next, mid.launchId).then(
    () => null,
    (e: unknown) => e
  );
  expect.soft(failure).toBeInstanceOf(Error);
  expect.soft(f.nativeRun(next.attemptId)).toBeNull();
  expect(f.wires.filter((w) => w.operation === 'turn.start')).toEqual([]);
});
it('P4: after a release refusal the scheduler must not prepare the predecessor launch again', async () => {
  const f = await fixture();
  const r = await f.publish('refused');
  const attempt = () => requireSchedulerExecutionAttempt(f.coreDb, r.attemptId);
  const owner = currentAdmittedTestNanoHostStorage(f.coreDb)!.owner;
  const handoff = vi.spyOn(owner.releaseRefusal, 'handoff');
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
  const slot = prior.launch.retainedStorage!;
  expect(slot.workSlotRef).toBeTruthy();
  // A lost handoff reply is an original-key readback, never another physical Delete.
  expect(handoff).toHaveBeenCalledTimes(1);
  await owner.releaseRefusal.handoff(...handoff.mock.calls[0]!);
  expect(f.native.effects.filter((e) => e.kind === 'sandbox.delete')).toHaveLength(1);
  expect(attempt()).toEqual(predecessor);
  await f.restart();
  const peer = await f.newPeer();
  try {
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
    const prepare = vi.spyOn(peer.executor, 'prepareLaunchForTurn');
    const wire = vi.spyOn(peer.runtime, 'acceptNanoHostHarnessCommand');
    const result = await peer
      .admitTurn(r.entry, { attemptId, launchId, candidateLaunchId: launchId })
      .then(
        async (accepted) => {
          await accepted.complete();
          return accepted;
        },
        (error: unknown) => error
      );
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0]![1]).toMatchObject({
      attemptId,
      freshLaunchId: launchId,
      turn: { id: r.entry.turnId, status: 'running' },
    });
    const selected = await prepare.mock.results[0]!.value;
    expect(selected.workerStorageChoice).toMatchObject({
      kind: 'selected',
      storageRef: slot.storageRef,
      reuseWorkSlotRef: slot.workSlotRef,
    });
    const successor = requireSchedulerExecutionAttempt(f.coreDb, attemptId);
    expect(attempt()).toEqual(predecessor);
    expect(f.history(r)).toEqual(prior);
    expect.soft(selected.launchId).toBe(launchId);
    expect(successor.launchId).toBe(launchId);
    expect(successor.inputRef).toBeTruthy();
    expect(successor.inputRef).not.toBe(predecessor.inputRef);
    if (result instanceof Error) {
      // A held or unavailable re-admission edge cannot send a second launch.
      expect(
        wire.mock.calls.filter(([request]) =>
          ['session.open', 'turn.start'].includes(request.operation)
        )
      ).toEqual([]);
      expect(f.store.getTurnById(r.entry.turnId).status).not.toBe('pending');
      expect(f.live(attemptId)).toEqual([]);
    } else {
      const run = f.history({ ...r, attemptId, launchId });
      expect(run.launch.launchId).toBe(launchId);
      expect(run.launch.retainedStorage).toMatchObject({
        storageRef: slot.storageRef,
        workSlotRef: slot.workSlotRef,
      });
      expect(run.launch.retainedStorage!.attachmentGeneration).toBeGreaterThan(
        slot.attachmentGeneration!
      );
    }
  } finally {
    await peer.restore();
  }
});
it('P4b: a refusal detach whose ACK is lost closes the original refusal once after reopen', async () => {
  const f = await fixture();
  const r = await f.publish('refused-lost-detach');
  const attempt = () => requireSchedulerExecutionAttempt(f.coreDb, r.attemptId);
  const owner = currentAdmittedTestNanoHostStorage(f.coreDb)!.owner;
  // Native evidence of the stop and its writer release, read from the committed file.
  const nativeStop = () =>
    readTestEvidence(f.coreDb, (sqlite) => {
      const session = getWorkerBackendSession({ sqlite }, r.attemptId);
      const { launch, reservation } = f.history(r);
      const slot = launch.retainedStorage;
      const runtime = sqlite
        .prepare(
          `SELECT lifecycle_state AS lifecycleState, stop_request_id AS stopRequestId
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
        )
        .get(reservation.incarnationId) as
        | { lifecycleState: string; stopRequestId: string | null }
        | undefined;
      return {
        session,
        creator: session && readNanoHostCreatorForSession({ sqlite }, session),
        runtime,
        // S12 Stopped commits exactly one original per physical Stop request.
        stopCommits: sqlite
          .prepare(
            'SELECT original_key AS originalKey FROM lifecycle_original_commits WHERE original_key = ?'
          )
          .all(`stop-complete:${runtime?.stopRequestId ?? reservation.incarnationId}`),
        storage: slot
          ? sqlite
              .prepare('SELECT * FROM worker_storage_bindings WHERE storage_ref = ?')
              .get(slot.storageRef)
          : undefined,
      };
    });
  // Every completed Core consumption of an idle Sandbox Delete receipt (not bridge.close).
  const coreDeleteReceipts = () =>
    f.coreDb.sqlite
      .prepare(
        `SELECT execution_id AS executionId, step_id AS stepId FROM control_execution_steps
         WHERE execution_id LIKE 'idle-cleanup:%' AND step_id LIKE 'effect:%:consume'
           AND json_extract(invocation_json, '$.carriage.operation') = 'sandbox.delete'
           AND state = 'completed' ORDER BY execution_id, step_id`
      )
      .all();
  const physicalDeletes = (effects: readonly { kind: string }[]) =>
    effects.filter((e) => e.kind === 'sandbox.delete').length;
  // The Worker commits the checked detach; its ACK never reaches the owner, then the Worker exits.
  let lost:
    | { stop: ReturnType<typeof nativeStop>; receipts: unknown[]; deletes: number }
    | undefined;
  // The Native stop as committed when a Core Delete receipt is first observed.
  let atFirstReceipt: ReturnType<typeof nativeStop> | undefined;
  // Name the outcome of each posted detach so a refused detach shows its own reason.
  const detachIds = new Set<number>();
  const detachRefusals: unknown[] = [];
  const post = Worker.prototype.postMessage;
  const posted = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: InstanceType<typeof Worker>,
    ...args: Parameters<typeof post>
  ) {
    const request = controlWorkerRequest(args[0]) as
      | { id: number; operation?: string; mutation?: { kind?: string } }
      | undefined;
    if (
      request?.operation === 'nanohost-owner' &&
      request.mutation?.kind === 'sandbox-release-refusal-detach'
    )
      detachIds.add(request.id);
    return post.apply(this, args);
  });
  onTestFinished(() => posted.mockRestore());
  const emit = Worker.prototype.emit;
  const fault = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
    this: InstanceType<typeof Worker>,
    event: string | symbol,
    ...args: unknown[]
  ) {
    const reply = controlWorkerReply(args[0]) as
      | { id?: number; operation?: string; status?: string; result?: { kind?: string } }
      | undefined;
    if (event === 'message' && reply?.status === 'error' && detachIds.has(reply.id!))
      detachRefusals.push(reply);
    if (event === 'message' && reply && !atFirstReceipt && coreDeleteReceipts().length > 0)
      atFirstReceipt = nativeStop();
    if (
      !lost &&
      event === 'message' &&
      reply?.operation === 'nanohost-owner' &&
      reply.status === 'ok' &&
      reply.result?.kind === 'sandbox-release-refusal-detach'
    ) {
      lost = {
        stop: nativeStop(),
        receipts: coreDeleteReceipts(),
        deletes: physicalDeletes(f.native.effects),
      };
      void this.terminate();
      return true;
    }
    return emit.call(this, event, ...args);
  });
  onTestFinished(() => fault.mockRestore());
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
      markSchedulerExecutionAttemptClosing(f.coreDb, {
        attemptId: r.attemptId,
        cause: 'sandbox-release-refusal',
        requireUnsubmitted: true,
      });
    })();
    expect(await owner.releaseRefusal.reconcile()).toHaveLength(1);
    // The refusal handoff runs here; the lost ACK may surface as a failure of this pass.
    await f.native.runtime.executionReconciler.runOnce().catch(() => undefined);
    throw new Error('Lost detach ACK at retained refusal.');
  });
  await expect(f.start(r)).rejects.toThrow();
  fault.mockRestore();
  posted.mockRestore();
  expect(detachIds.size, 'The refusal handoff must post its checked detach').toBeGreaterThan(0);
  expect(
    lost,
    `The checked refusal detach must commit before the Core handoff; refusals: ${JSON.stringify(detachRefusals)}`
  ).toBeDefined();
  // At the lost ACK the exact Native stop is committed with the detach. No Core receipt yet.
  expect(lost!.stop.session).toMatchObject({ state: 'cleaned' });
  expect(lost!.stop.creator).toBeTruthy();
  expect(lost!.stop.runtime).toMatchObject({
    lifecycleState: 'stopped',
    stopRequestId: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(lost!.stop.stopCommits).toHaveLength(1);
  expect(lost!.receipts.length).toBeLessThanOrEqual(1);
  // A Core Delete receipt observed by this cut was written after the verified Native stop.
  if (lost!.receipts.length > 0)
    expect(
      atFirstReceipt?.runtime,
      `receipts ${JSON.stringify(lost!.receipts)} stop ${JSON.stringify(lost!.stop.runtime)}`
    ).toEqual(lost!.stop.runtime);
  expect(lost!.deletes).toBe(1);
  // The owner reopens and the existing pump closes the original refusal.
  await f.restart();
  const peer = await f.newPeer();
  try {
    const reopened = currentAdmittedTestNanoHostStorage(f.coreDb)!.owner;
    await reopened.releaseRefusal.reconcile();
    await peer.runtime.executionReconciler.runOnce();
    expect(attempt()).toMatchObject({
      phase: 'closed',
      terminalCause: 'sandbox-release-refusal',
      launchId: r.launchId,
    });
    // One Native release: the stop and writer release committed at the cut are unchanged.
    expect(nativeStop()).toEqual(lost!.stop);
    // One Core Delete receipt. The verified stop was committed at the cut, so a receipt
    // written after the reopen follows it.
    const receipts = coreDeleteReceipts();
    expect(receipts).toHaveLength(1);
    expect(
      readConsumedIdleDelete(f.coreDb, lost!.stop.session!, lost!.stop.creator!)
    ).toMatchObject({ kind: 'idle-deleted' });
    // No second physical Delete on either owner generation.
    expect(physicalDeletes(f.native.effects) + physicalDeletes(peer.effects)).toBe(1);
    // A further pass is a readback: no second release, Delete or receipt.
    await reopened.releaseRefusal.reconcile();
    await peer.runtime.executionReconciler.runOnce();
    expect(nativeStop()).toEqual(lost!.stop);
    expect(coreDeleteReceipts()).toEqual(receipts);
    expect(physicalDeletes(f.native.effects) + physicalDeletes(peer.effects)).toBe(1);
  } finally {
    await peer.restore();
  }
});
it('P6: control-loop p99 during queued JOIN, slow AEP and Vault and concurrent reports is at most 20 ms', async () => {
  const f = await fixture();
  const { r: first, h } = await f.first();
  await prepareSandboxFixtureWorker();
  // Test evidence feeds only the modeled peer's own report below.
  const proof = readTestEvidence(f.coreDb, (db) =>
    readSandboxTurnSession(db, h.reservation, digest)
  )!;
  expect(proof).toBeDefined();
  f.changeImage();
  const next = await f.publish('measured');
  const db = openWorkspaceDb(f.root, workspaceId);
  const owner = getControlStoreWorkerClient();
  let reports = 0;
  let vault = 0;
  let reads = 0;
  let running = true;
  const elapsed: number[] = [];
  const receive = Promise.withResolvers<void>();
  // A separate clock source keeps posting while the control loop is blocked.
  const clock = new Worker(
    `
      const { parentPort } = require('node:worker_threads');
      const timer = setInterval(() => parentPort.postMessage(performance.now()), 5);
      parentPort.once('message', () => {
        clearInterval(timer);
        parentPort.close();
      });
    `,
    { eval: true }
  );
  clock.once('error', receive.reject);
  clock.on('message', (sent: number) => {
    elapsed.push(performance.now() - sent);
    receive.resolve();
  });
  const fileRead = fs.readFileSync;
  const delay = new Int32Array(new SharedArrayBuffer(4));

  let opened: unknown;
  const slowRead = vi.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
    if (running && String(path).includes(`/${first.launchId}/aep-snapshots/`)) {
      reads++;
      Atomics.wait(delay, 0, 0, 45);
    }
    return fileRead(path, options);
  });
  syncBuiltinESMExports();
  try {
    await receive.promise;
    const load = (async () => {
      while (running) {
        const referenceId = testEntityId('vault', `join-load-${vault}`);
        // Replay the original Workspace-only report before submitting each Vault write.
        sandboxFixture(db.sqlite.name)('reportSession', {
          reservation: h.reservation,
          participantId: proof.participantId,
          sessionRef: `sha256:${digest}`,
          nativeReceipt: proof.receiptDigest,
          timestamp: new Date().toISOString(),
        });
        reports++;
        await new Promise<void>((resolve) => setTimeout(resolve, 45));
        await owner.vault(f.coreDb, 'reference-create', {
          referenceId,
          ownerScope: 'workspace',
          workspaceId,
          displayName: 'JOIN control-loop load',
          secretKind: 'github-token',
          backendKind: 'encrypted-file',
          backendLocator: `synthetic-join-${vault}`,
        });
        vault++;
      }
    })();

    f.at((point) => {
      if (point === 'publish') {
        opened = f.binding();
        running = false;
        clock.postMessage('done');
      }
    });
    const completed = await Promise.allSettled([
      load,
      f.start(next).finally(() => {
        running = false;
      }),
    ]);
    for (const result of completed) if (result.status === 'rejected') throw result.reason;
  } finally {
    running = false;
    slowRead.mockRestore();
    syncBuiltinESMExports();
    await clock.terminate();
    db.sqlite.close();
  }
  expect(opened).toMatchObject({ currentRun: next.attemptId });
  expect(f.wires.filter((w) => w.operation === 'session.open')).toMatchObject([
    { resume: { locator: first.launchId, digest } },
  ]);
  expect(vault).toBeGreaterThan(0);
  expect(reports).toBe(vault);
  expect(elapsed.length).toBeGreaterThanOrEqual(100);
  elapsed.sort((a, b) => a - b);
  const p99 = elapsed[Math.ceil(elapsed.length * 0.99) - 1]!;
  console.info(
    'P6',
    JSON.stringify({ reads, reports, vault, n: elapsed.length, p99Ms: p99, maxMs: elapsed.at(-1) })
  );
  expect(p99).toBeLessThanOrEqual(20);
});
