// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  endOfTask,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { DEFAULT_IDEMPOTENCY_TTL_MS } from './core-write-operation-table.js';
import { coreDbPath } from './fs-layout.js';

/* The anchors are in docs/core/fault-tolerance.md, docs/core/sandboxes.md and docs/core/policy.md. */

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Core is lost while a Worker runs. The new Core has no Host yet, and the Host proves no stop. */
async function lostWork(): Promise<{ core: Core; host: OutsideHost; task: WorkerTask }> {
  const { workspaceId, owner } = seed.team;
  const { core: lost, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  host.stops = false;
  const task = await startTask(lost, workspaceId, owner);
  await workerTurn(host, task);
  await lost.kill();
  await host.disconnect();
  const core = await startCore({ dataRoot: lost.dataRoot, mode: 'server', identified: true });
  return { core, host, task };
}

/** What an administrator sees of everything that is still held. */
async function cleanupView(core: Core) {
  const view = ok(
    await core.call('administration.cleanup-read', {}, seed.team.administrator.session)
  );
  return {
    view,
    // biome-ignore lint/suspicious/noExplicitAny: The operation checked its own answer.
    of: (source: string): any[] =>
      view.items.filter((item: { source: string }) => item.source === source),
  };
}

/** The one Sandbox that Core still holds, and what the view says about it. */
async function heldSandbox(core: Core) {
  const held = (await cleanupView(core)).of('sandbox-runtime');
  expect(held).toHaveLength(1);
  return held[0];
}

const interrupted = (core: Core, task: WorkerTask) =>
  expect
    .poll(async () => (await readTask(core, task, seed.team.owner)).status, { timeout: 30_000 })
    .toBe('interrupted');

it('shows an administrator every Sandbox that lost work still holds, and says when its state is not known', async () => {
  // A-FLT-50, A-FLT-54
  const { core, host, task } = await lostWork();
  await interrupted(core, task);

  const { view, of } = await cleanupView(core);
  expect(view.incomplete).toBe(false);
  const [attempt] = of('execution-attempt');
  expect(attempt).toMatchObject({
    target: { turnId: task.turnId, threadId: task.threadId },
    state: { phase: 'closing', disposition: 'unknown' },
    evidence: { kind: 'unknown' },
  });
  // No Host is connected, so nobody can tell what became of the Sandbox.
  const sandbox = await heldSandbox(core);
  expect(sandbox).toMatchObject({
    state: { physicalEpochRelation: 'unknown' },
    evidence: { kind: 'unknown', reason: 'unavailable' },
  });
  const [volume] = of('worker-storage');
  expect(attempt.abandonment.remainingScopeRefs).toEqual([
    `sandbox:${sandbox.target.sandboxRuntimeId}`,
    `volume:${volume.target.storageRef}`,
  ]);

  // The Host is back, and it does not prove that the Sandbox is gone.
  await host.connect();
  await expect
    .poll(async () => (await heldSandbox(core)).state.physicalEpochRelation, { timeout: 30_000 })
    .toBe('same');
  expect(await heldSandbox(core)).toMatchObject({
    target: sandbox.target,
    evidence: { kind: 'unknown', reason: 'missing' },
  });
});

it('frees a Thread from lost work by one decision of an administrator, and keeps the Sandbox held', async () => {
  // A-FLT-30, A-FLT-54, A-FLT-80
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host, task } = await lostWork();
  await interrupted(core, task);
  await host.connect();

  const next = { workspaceId, threadId: task.threadId, input: 'Go on.' };
  const startNext = (requestId: string) => core.call('task.start', next, owner.session, requestId);
  const refusedId = randomUUID();
  expect(await startNext(refusedId)).toMatchObject({
    status: 409,
    body: { code: 'recovery_required' },
  });

  const [{ target, abandonment }] = (await cleanupView(core)).of('execution-attempt');
  const { expectedRevision, scopes, remainingScopeRefs } = abandonment;
  const abandon = (requestId: string, change = {}) =>
    core.call(
      'administration.attempt-abandon',
      { attemptId: target.attemptId, expectedRevision, scopes, ...change },
      administrator.session,
      requestId
    );
  // The decision names all that it gives up, and nothing else.
  const [turnScope, threadScope, ...others] = scopes;
  const foreign = { scopeRef: remainingScopeRefs[0], missingHandoffRefs: [] };
  for (const selection of [
    [threadScope, ...others],
    [...scopes, foreign],
    [{ ...turnScope, missingHandoffRefs: [] }, threadScope, ...others],
  ])
    expect(await abandon(randomUUID(), { scopes: selection })).toMatchObject({
      status: 409,
      body: { code: 'attempt_scopes_mismatch' },
    });
  expect((await abandon(randomUUID(), { scopes: [turnScope, turnScope] })).status).toBe(400);

  const before = await readTask(core, task, owner);
  const requestId = randomUUID();
  const done = ok(await abandon(requestId));
  expect(done.remainingScopeRefs).toEqual(remainingScopeRefs);
  // The repeat finds the first decision, and the same request cannot decide something else.
  expect(ok(await abandon(requestId, { scopes: [...scopes].reverse() }))).toEqual(done);
  expect(await abandon(requestId, { expectedRevision: expectedRevision + 1 })).toMatchObject({
    status: 409,
    body: { code: 'idempotency_key_conflict' },
  });
  expect(await abandon(randomUUID())).toMatchObject({
    status: 409,
    body: { code: 'revision_conflict' },
  });

  // The outcome stays unknown, and the Thread takes work again. The refused request starts nothing later.
  expect(await readTask(core, task, owner)).toEqual(before);
  host.worker = completeTurn;
  expect(ok(await startNext(refusedId)).turn.status).toBe('failed');
  const started = ok(await startNext(randomUUID()));
  const { of } = await cleanupView(core);
  expect(of('execution-attempt').filter((item) => item.target.turnId === task.turnId)).toEqual([]);
  // The decision frees no place on the Host.
  expect(`sandbox:${(await heldSandbox(core)).target.sandboxRuntimeId}`).toBe(
    remainingScopeRefs[0]
  );
  expect(host.turns).toHaveLength(1);

  // The decision names what ended each writer, and what was still held. It stays as it was.
  const decision = async (of: Core) => {
    const { auditEvents } = ok(
      await of.call('audit.server-list', { limit: 200 }, administrator.session)
    );
    return auditEvents.filter(
      (event: { action: string }) => event.action === 'scheduler.scoped-abandonment'
    );
  };
  const kept = await decision(core);
  expect(kept).toHaveLength(1);
  expect(kept[0]).toMatchObject({ actor: { id: administrator.userId }, requestId });
  const record = JSON.parse(kept[0].summary);
  expect(record).toMatchObject({
    attemptId: target.attemptId,
    released: expect.arrayContaining([
      { ...turnScope, endedBy: 'turn' },
      { ...threadScope, endedBy: 'attempt' },
      ...others.map((scope: object) => ({ ...scope, endedBy: 'attempt' })),
    ]),
    proof: {
      turn: { turnId: task.turnId, status: 'interrupted', completedAt: before.completedAt },
      attempt: { phase: 'closing', disposition: 'unknown' },
    },
    remainingScopeRefs,
  });
  expect(record.released).toHaveLength(scopes.length);
  expect(record.proof.attempt.terminalCause).toBeTruthy();

  // Later the Host proves the end of the Sandbox, and the next Turn gets its place.
  host.stops = true;
  const following = await endOfTask(core, host, { ...task, turnId: started.turn.id }, owner);
  expect(following.status).toBe('completed');
  await expect
    .poll(async () => (await cleanupView(core)).of('sandbox-runtime'), { timeout: 30_000 })
    .toEqual([]);
  // The decision still shows what was held, also after a restart.
  await host.disconnect();
  await core.kill();
  const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  expect(await decision(again)).toEqual(kept);
  const repeat = () =>
    again.call(
      'administration.attempt-abandon',
      { attemptId: target.attemptId, expectedRevision, scopes },
      administrator.session,
      requestId
    );
  expect(ok(await repeat())).toEqual(done);

  // An event that contradicts itself answers nothing, with a receipt and after the receipt expired.
  const records = new Database(coreDbPath(core.dataRoot));
  const keep = (summary: object) =>
    records
      .prepare('UPDATE audit_events SET summary = ? WHERE audit_event_id = ?')
      .run(JSON.stringify(summary), kept[0].id);
  const [heldRef, ...otherRefs] = record.remainingScopeRefs;
  const damaged = [
    { ...record, remainingScopeRefs: [`${heldRef.slice(0, -1)}_`, ...otherRefs] },
    { ...record, released: record.released.slice(1) },
    { ...record, proof: undefined },
  ];
  try {
    for (const isExpired of [false, true]) {
      if (isExpired)
        records
          .prepare(
            'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
          )
          .run(
            new Date(0).toISOString(),
            new Date(DEFAULT_IDEMPOTENCY_TTL_MS).toISOString(),
            requestId
          );
      for (const summary of damaged) {
        keep(summary);
        expect(await repeat()).toMatchObject({
          status: 409,
          body: { code: 'recovery_required' },
        });
      }
      keep(record);
      expect(ok(await repeat())).toEqual(done);
    }
  } finally {
    records.close();
  }
}, 180_000);
