import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerGovernanceBackendCapabilities } from '@openkit/config-schema';
import {
  ProductTurnSchema,
  SseEventEnvelopeSchema,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { FsStore } from '../lib/store.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openWorkspaceDb } from '../storage/db.js';
import { publishImmutableProductJson } from '../storage/immutable-content.js';
import { closeWorkspaceProductReadHandles } from '../storage/main-read-handles.js';
import { publishedTurnState, turnRowJson } from '../storage/retained-work-metadata-v1.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import { terminalizeGovernedWorkerTurn } from './worker-turn-failure.js';

/** Persist a governed Turn and its original T1 launch. */
async function createFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-turn-failure-'));
  const store = await createDemoStore({ dataRoot });
  const queued = await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    'th_00000000-0000-7000-8000-000000000001',
    'Run governed worker',
    { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    null,
    {
      startedAt: '2026-07-15T00:00:00.000Z',
      status: 'pending',
      agentId: 'agent_codex_host',
      executorKind: 'worker',
      turnId: 'tu_00000000-0000-7cfa-813c-d5549b2b9ef9',
    }
  );
  const turn = admitTestWorkerTurn(store, queued, 'launch_00000000-0000-770e-a08d-6c9479c1d1f5');
  return { dataRoot, store, turn };
}

/** Seeds an actual partial retained row before the native host resumes; no production write path is used. */
async function seedHistoricalTurn(
  store: FsStore,
  turnId: string,
  patch: Parameters<FsStore['updateTurn']>[1]
) {
  const turn = store.getTurnById(turnId);
  await shutdownControlStoreWorkerClient();
  const db = openWorkspaceDb(store.getDataRoot()!, workspaceIdForOwner(turn.owner));
  try {
    const row = db.sqlite
      .prepare('SELECT record_json FROM control_turns WHERE id=?')
      .get(turnId) as { record_json: string };
    db.sqlite
      .prepare('UPDATE control_turns SET status=?, record_json=?, revision=revision+1 WHERE id=?')
      .run(
        publishedTurnState(patch.status ?? turn.status),
        turnRowJson({ ...JSON.parse(row.record_json), status: turn.status, ...patch }),
        turnId
      );
  } finally {
    db.sqlite.close();
  }
}

/** Publishes the exact historical immutable event to stopped native history, including partial old terminal states. */
async function seedHistoricalEvent(
  store: FsStore,
  turnId: string,
  draft: Parameters<FsStore['persistTurnEvent']>[1]
) {
  const turn = store.getTurnById(turnId);
  await shutdownControlStoreWorkerClient();
  const scope = nativeProductScope(store.getDataRoot()!, turn.owner);
  const db = openWorkspaceDb(store.getDataRoot()!, workspaceIdForOwner(turn.owner));
  try {
    const sequence =
      (
        db.sqlite
          .prepare(
            "SELECT max(sequence) AS n FROM control_product_entries WHERE kind='event' AND turn_id=?"
          )
          .get(turnId) as { n: number | null }
      ).n ?? 0;
    const event = SseEventEnvelopeSchema.parse({
      protocolVersion: '0.6.0',
      timestamp: '2026-07-15T00:00:30.000Z',
      ...draft,
      sequence: sequence + 1,
    });
    const content = await publishImmutableProductJson(
      scope.contentMount,
      scope.owner,
      join(store.getDataRoot()!, 'fixture-staging'),
      writeRetainedV1(event)
    );
    db.sqlite
      .prepare(
        "INSERT INTO control_product_entries (kind,turn_id,sequence,id,revision,schema_version,content_json,identity_json) VALUES ('event',?,?,?,1,1,?,?)"
      )
      .run(
        turnId,
        event.sequence,
        `${turnId}:${event.sequence}`,
        JSON.stringify(content),
        JSON.stringify({ threadId: turn.threadId, turnId })
      );
  } finally {
    db.sqlite.close();
  }
}

/** Runs the shared governed-worker failure projection. */
async function projectFailure(store: FsStore) {
  return await terminalizeGovernedWorkerTurn({
    launchId: 'launch_00000000-0000-770e-a08d-6c9479c1d1f5',
    completedAt: '2026-07-15T00:01:00.000Z',
    errorCode: 'worker_governance_restart_recovery',
    message: 'Worker execution stopped during NanoCore restart recovery.',
    outcome: 'failed',
    requestId: null,
    store,
    turnId: 'tu_00000000-0000-7cfa-813c-d5549b2b9ef9',
  });
}

/** Runs the shared governed-worker interruption projection. */
async function projectInterruption(store: FsStore) {
  return await terminalizeGovernedWorkerTurn({
    launchId: 'launch_00000000-0000-770e-a08d-6c9479c1d1f5',
    completedAt: '2026-07-15T00:01:00.000Z',
    errorCode: 'worker_governance_restart_recovery',
    message: 'Worker execution was interrupted during NanoCore restart recovery.',
    outcome: 'interrupted',
    requestId: null,
    store,
    turnId: 'tu_00000000-0000-7cfa-813c-d5549b2b9ef9',
  });
}

describe('governed worker turn failure projection', () => {
  it('repairs a decided delivery_unknown failure after a cold restart without changing its outcome', async () => {
    const { dataRoot, store, turn } = await createFixture();
    await store.updateTurn(turn.id, {
      status: 'failed',
      completedAt: '2026-07-15T00:00:30.000Z',
      error: { code: 'delivery_unknown', message: 'Outcome delivery could not be proved.' },
    });
    const decided = store.getTurnById(turn.id);
    const restarted = new FsStore({ dataRoot });
    await projectFailure(restarted);
    await projectFailure(restarted);
    expect(restarted.getTurnById(turn.id)).toEqual(decided);
    expect(
      restarted.getTurnLineage(restarted.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9'))
        ?.launchId
    ).toBe('launch_00000000-0000-770e-a08d-6c9479c1d1f5');
    expect(
      restarted.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed')
    ).toHaveLength(1);
  });

  it('retains the first normalized explanation in cold reads, lists and terminal events', async () => {
    const { dataRoot, store, turn } = await createFixture();
    const explanation = {
      code: 'git_fetch_http_refused',
      stage: 'workspace_materialization',
      operation: 'git.fetch',
      dependency: 'git_remote',
      producer: 'worker-shim',
      observedAt: '2026-09-22T00:00:00.000Z',
      basis: 'direct_observation',
      subprocess: 'exit',
      httpStatus: 403,
      enforcement: 'unavailable',
      evidence: { availability: 'partial', outputTruncated: false },
    } as const;
    await terminalizeGovernedWorkerTurn({
      launchId: 'launch_00000000-0000-770e-a08d-6c9479c1d1f5',
      completedAt: '2026-09-22T00:00:01.000Z',
      errorCode: 'worker_governance_turn_failed',
      message: 'Repository HTTP refusal; attribution unavailable.',
      explanation,
      outcome: 'failed',
      requestId: null,
      store,
      turnId: turn.id,
    });
    const cold = new FsStore({ dataRoot });
    // Restart repair cannot replace the original diagnostic with a generic cleanup error.
    await projectFailure(cold);
    expect(cold.getTurnById(turn.id).error?.explanation).toEqual(explanation);
    expect(
      ProductTurnSchema.parse(
        cold.listThreadTurns(workspaceIdForOwner(turn.owner), turn.threadId)[0]
      ).error?.explanation
    ).toEqual(explanation);
    const events = cold.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed');
    expect(events).toHaveLength(1);
    expect(SseEventEnvelopeSchema.parse(events[0])).toMatchObject({
      data: { turn: { error: { explanation } } },
    });
    expect(JSON.stringify({ turn: cold.getTurnById(turn.id), events })).not.toContain(
      'canary-secret'
    );
  });

  it('treats a missing pre-anchor turn as an idempotent no-op', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-turn-failure-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });

    expect(await projectFailure(store)).toEqual({ status: 'missing' });
  });

  it('fails an existing turn when it failed before launch', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-turn-failure-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Crash before launch',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      {
        turnId: 'tu_00000000-0000-7cfa-813c-d5549b2b9ef9',
      }
    );

    expect(await projectFailure(store)).toMatchObject({ status: 'failed' });
    expect(store.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')).toMatchObject({
      status: 'failed',
    });
    expect(
      store
        .getTurnEvents('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')
        .filter(
          (event) =>
            event.event === 'turn.completed' &&
            event.data.type === 'turn-completed' &&
            event.data.stopReason === 'error'
        )
    ).toHaveLength(1);
  });

  it('interrupts an anchored turn exactly once after restart cleanup', async () => {
    const { dataRoot, store } = await createFixture();

    expect(await projectInterruption(store)).toMatchObject({ status: 'interrupted' });
    expect(await projectInterruption(new FsStore({ dataRoot }))).toMatchObject({
      status: 'interrupted',
    });

    const reloaded = new FsStore({ dataRoot });
    expect(reloaded.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')).toMatchObject({
      error: {
        code: 'worker_governance_restart_recovery',
        message: 'Worker execution was interrupted during NanoCore restart recovery.',
      },
      status: 'interrupted',
    });
    expect(
      reloaded.getTurnLineage(reloaded.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9'))
        ?.launchId
    ).toBe('launch_00000000-0000-770e-a08d-6c9479c1d1f5');
    expect(
      reloaded
        .getTurnEvents('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')
        .filter(
          (event) =>
            event.event === 'turn.completed' &&
            event.data.type === 'turn-completed' &&
            event.data.stopReason === 'aborted'
        )
    ).toHaveLength(1);
  });

  it('fails closed when product-store reads fail for reasons other than not-found', async () => {
    const { store } = await createFixture();
    const turnRead = vi.spyOn(store, 'getTurnById').mockImplementation(() => {
      throw new Error('turn store is corrupt');
    });

    await expect(projectFailure(store)).rejects.toThrow('turn store is corrupt');
    turnRead.mockRestore();
  });

  it('preserves a durable successful terminal event when the turn row is still running', async () => {
    const { dataRoot, store, turn } = await createFixture();
    const completed = {
      ...turn,
      completedAt: '2026-07-15T00:00:30.000Z',
      error: null,
      status: 'completed' as const,
    };
    await seedHistoricalEvent(store, turn.id, {
      data: { stopReason: 'completed', turn: completed, type: 'turn-completed' },
      event: 'turn.completed',
      requestId: null,
      threadId: turn.threadId,
      turnId: turn.id,
      workspaceId: workspaceIdForOwner(turn.owner),
    });

    expect(await projectFailure(store)).toMatchObject({ status: 'completed' });

    const reloaded = new FsStore({ dataRoot });
    expect(reloaded.getTurnById(turn.id)).toMatchObject({
      completedAt: '2026-07-15T00:00:30.000Z',
      error: null,
      status: 'completed',
    });
    expect(
      reloaded
        .getTurnEvents(turn.id)
        .filter(
          (event) =>
            event.event === 'turn.completed' &&
            event.data.type === 'turn-completed' &&
            event.data.stopReason === 'error'
        )
    ).toEqual([]);
  });

  it('fails a running turn exactly once across store reloads', async () => {
    const { dataRoot, store } = await createFixture();

    expect(await projectFailure(store)).toMatchObject({ status: 'failed' });
    expect(await projectFailure(new FsStore({ dataRoot }))).toMatchObject({ status: 'failed' });

    const reloaded = new FsStore({ dataRoot });
    expect(reloaded.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')).toMatchObject({
      error: {
        code: 'worker_governance_restart_recovery',
        message: 'Worker execution stopped during NanoCore restart recovery.',
      },
      status: 'failed',
    });
    expect(
      reloaded.getTurnLineage(reloaded.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9'))
        ?.launchId
    ).toBe('launch_00000000-0000-770e-a08d-6c9479c1d1f5');
    expect(
      reloaded
        .getTurnEvents('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')
        .filter(
          (event) =>
            event.event === 'turn.completed' &&
            event.data.type === 'turn-completed' &&
            event.data.stopReason === 'error'
        )
    ).toHaveLength(1);
  });

  it('preserves a completed turn and its original launch', async () => {
    const { dataRoot, store } = await createFixture();
    const completed = await store.updateTurn('tu_00000000-0000-7cfa-813c-d5549b2b9ef9', {
      completedAt: '2026-07-15T00:00:30.000Z',
      error: null,
      status: 'completed',
    });
    await seedHistoricalEvent(store, completed.id, {
      data: { stopReason: 'completed', turn: completed, type: 'turn-completed' },
      event: 'turn.completed',
      requestId: null,
      threadId: completed.threadId,
      turnId: completed.id,
      workspaceId: workspaceIdForOwner(completed.owner),
    });

    expect(await projectFailure(store)).toMatchObject({ status: 'completed' });

    const reloaded = new FsStore({ dataRoot });
    expect(reloaded.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')).toMatchObject({
      error: null,
      status: 'completed',
    });
    expect(
      reloaded.getTurnLineage(reloaded.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9'))
        ?.launchId
    ).toBe('launch_00000000-0000-770e-a08d-6c9479c1d1f5');
    expect(
      reloaded
        .getTurnEvents('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')
        .filter(
          (event) =>
            event.event === 'turn.completed' &&
            event.data.type === 'turn-completed' &&
            event.data.stopReason === 'error'
        )
    ).toEqual([]);
  });

  it('repairs missing success events for an already completed turn exactly once', async () => {
    const { dataRoot, store } = await createFixture();
    await store.updateTurn('tu_00000000-0000-7cfa-813c-d5549b2b9ef9', {
      completedAt: '2026-07-15T00:00:30.000Z',
      error: null,
      status: 'completed',
    });

    expect(await projectFailure(store)).toMatchObject({ status: 'completed' });
    expect(await projectFailure(new FsStore({ dataRoot }))).toMatchObject({ status: 'completed' });

    const events = new FsStore({ dataRoot }).getTurnEvents(
      'tu_00000000-0000-7cfa-813c-d5549b2b9ef9'
    );
    expect(
      events.filter(
        (event) =>
          event.event === 'turn.completed' &&
          event.data.type === 'turn-completed' &&
          event.data.stopReason === 'completed'
      )
    ).toHaveLength(1);
    expect(
      events.filter(
        (event) =>
          event.event === 'turn.completed' &&
          event.data.type === 'turn-completed' &&
          event.data.stopReason === 'error'
      )
    ).toEqual([]);
  });

  it.each(['completed', 'interrupted', 'cancelled', 'failed'] as const)(
    'preserves an authoritative %s turn instead of replacing its outcome',
    async (status) => {
      const { dataRoot, store } = await createFixture();
      const originalError =
        status === 'failed'
          ? { code: 'original_product_failure', message: 'Preserve the original failure.' }
          : null;

      await seedHistoricalTurn(store, 'tu_00000000-0000-7cfa-813c-d5549b2b9ef9', {
        completedAt: '2026-07-15T00:00:30.000Z',
        error: originalError,
        status,
      });

      expect(await projectFailure(store)).toMatchObject({ status });

      const reloaded = new FsStore({ dataRoot });
      expect(reloaded.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')).toMatchObject({
        error: originalError,
        status,
      });
      expect(
        reloaded.getTurnLineage(reloaded.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9'))
          ?.launchId
      ).toBe('launch_00000000-0000-770e-a08d-6c9479c1d1f5');
      expect(
        reloaded
          .getTurnEvents('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')
          .filter(
            (event) =>
              event.event === 'turn.completed' &&
              event.data.type === 'turn-completed' &&
              event.data.stopReason === 'error'
          )
      ).toEqual([]);
    }
  );

  it.each(['worker_governance_restart_recovery', 'unsupported_gateway_feature'])(
    'repairs a missing terminal event after a cold retry of %s without replacing its diagnostic',
    async (errorCode) => {
      const { dataRoot, store } = await createFixture();
      const originalError = {
        code: errorCode,
        message:
          errorCode === 'unsupported_gateway_feature'
            ? 'The Gateway cannot preserve the requested features for the selected model route. Choose a compatible model route and start a new Task in the same Thread to continue its native conversation. If you need a fresh native conversation, start the Task in a new Thread.'
            : 'Worker execution stopped during NanoCore restart recovery.',
      };
      const completedAt = '2026-07-15T00:00:45.000Z';
      const terminalEventWrite = vi
        .spyOn(store, 'completeTurn')
        .mockImplementation(async (turnId, patch) => {
          // The fixture models a retained pre-transfer partial decision, before the native atomic terminal owner existed.
          await seedHistoricalTurn(store, turnId, patch);
          throw new Error('terminal event store unavailable');
        });

      await expect(
        terminalizeGovernedWorkerTurn({
          launchId: 'launch_00000000-0000-770e-a08d-6c9479c1d1f5',
          completedAt,
          errorCode,
          message: originalError.message,
          outcome: 'failed',
          requestId: null,
          store,
          turnId: 'tu_00000000-0000-7cfa-813c-d5549b2b9ef9',
        })
      ).rejects.toThrow(AggregateError);
      terminalEventWrite.mockRestore();

      const partial = new FsStore({ dataRoot });
      expect(partial.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')).toMatchObject({
        completedAt,
        error: originalError,
        status: 'failed',
      });
      expect(
        partial.getTurnLineage(partial.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9'))
          ?.launchId
      ).toBe('launch_00000000-0000-770e-a08d-6c9479c1d1f5');
      expect(
        partial
          .getTurnEvents('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')
          .filter((event) => event.event === 'turn.completed')
      ).toEqual([]);

      expect(await projectFailure(partial)).toMatchObject({ status: 'failed' });
      const repaired = new FsStore({ dataRoot });
      expect(repaired.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')).toMatchObject({
        completedAt,
        error: originalError,
        status: 'failed',
      });
      expect(
        repaired.getTurnLineage(repaired.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9'))
          ?.launchId
      ).toBe('launch_00000000-0000-770e-a08d-6c9479c1d1f5');
      const terminalEvents = repaired
        .getTurnEvents('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')
        .filter((event) => event.event === 'turn.completed');
      expect(terminalEvents).toHaveLength(1);
      expect(SseEventEnvelopeSchema.parse(terminalEvents[0])).toMatchObject({
        data: {
          type: 'turn-completed',
          stopReason: 'error',
          turn: { completedAt, error: originalError, status: 'failed' },
        },
      });
      await projectFailure(repaired);
      expect(
        new FsStore({ dataRoot })
          .getTurnEvents('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')
          .filter((event) => event.event === 'turn.completed')
      ).toEqual(terminalEvents);
    }
  );

  it('repairs a partial normal worker failure during restart without replacing its error', async () => {
    const { dataRoot, store } = await createFixture();
    await store.updateTurn('tu_00000000-0000-7cfa-813c-d5549b2b9ef9', {
      completedAt: '2026-07-15T00:00:45.000Z',
      error: {
        code: 'worker_governance_turn_failed',
        message: 'The original worker execution failed.',
      },
      status: 'failed',
    });

    expect(await projectFailure(store)).toMatchObject({
      error: {
        code: 'worker_governance_turn_failed',
        message: 'The original worker execution failed.',
      },
      status: 'failed',
    });

    const reloaded = new FsStore({ dataRoot });
    expect(
      reloaded.getTurnLineage(reloaded.getTurnById('tu_00000000-0000-7cfa-813c-d5549b2b9ef9'))
        ?.launchId
    ).toBe('launch_00000000-0000-770e-a08d-6c9479c1d1f5');
    expect(
      reloaded
        .getTurnEvents('tu_00000000-0000-7cfa-813c-d5549b2b9ef9')
        .filter(
          (event) =>
            event.event === 'turn.completed' &&
            event.data.type === 'turn-completed' &&
            event.data.stopReason === 'error'
        )
    ).toHaveLength(1);
  });

  it('terminalizes setup failures after the turn and worker session exist', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-setup-fail-'));
    const coreDb = createTestCoreDb(dataRoot);
    onTestFinished(() => disposeTestStore(dataRoot, coreDb));
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const threadId = 'th_00000000-0000-7000-8000-000000000001';
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId });
    const createdTurn = await store.createTurn(
      workspaceId,
      threadId,
      'Fail worker setup',
      { kind: 'user', id: LOCAL_USER_ID },
      null
    );
    const turn = await store.updateTurn(createdTurn.id, { agentId: 'agent_codex_host' });
    const launchId = testEntityId('launch', 'as_setup_fail_1');
    const attemptId = testEntityId('attempt', `lease_${turn.id}`);
    const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
    const sandboxBindingRef = `lease-binding:${turn.id}`;
    const requestId = '00000000-0000-4000-8000-000000000106';
    const queueEntry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:setup-fail:${turn.id}`,
      requestId,
      requestedAgentId: 'agent_codex_host',
      workspaceId,
      threadId,
      turnId: turn.id,
      text: 'Fail worker setup',
      triggerActor: turn.triggerActor,
    });
    await withWorkerWorkspaceMembership(
      coreDb,
      { mode: 'workspace', workspaceId, listMembers: true },
      () =>
        recordTestExecutionAttempt(coreDb, {
          entry: queueEntry,
          attemptId,
          bindingRef: sandboxBindingRef,
          inputRef: packageSnapshotId,
          launchId,
        })
    );

    const minimalBackend: WorkerGovernanceBackend = {
      id: 'nanohost',
      async describeCapabilities(): Promise<WorkerGovernanceBackendCapabilities> {
        return {
          capabilities: ['container', 'transcript-sink', 'worker-control'],
          dynamicCapabilities: [],
          kind: 'openshell',
          version: '0.0.63',
        };
      },
      async validatePackage() {
        return [];
      },
      planSession(environmentPackage) {
        return {
          launchId: environmentPackage.scope.launchId,
          backendKind: 'openshell',
          backendSessionId: testEntityId('sbxi', launchId),
          deploymentId: 'deployment_setup_fail',
          packageSnapshotId: environmentPackage.snapshotId,
          runtimeTargetId: 'target_setup_fail',
          stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
          transientProviderInstanceId: null,
        };
      },
      async materialize(_environmentPackage, context) {
        await context?.beforeMaterialization?.();
        throw new Error('worker setup failed after session creation');
      },
      async prepareLaunch() {},
      async submit() {
        throw new Error('Submit must not run after materialization failure.');
      },
      async inspect() {
        throw new Error('Inspect must not run after materialization failure.');
      },
      async collectEvidence() {
        return [];
      },
      async collectWorkspaceChanges() {
        return [];
      },
      async collectTranscript() {
        return { eventsJsonl: '' };
      },
      async cleanupSession() {},
      async cancel(input) {
        return {
          ...input,
          disposition: 'accepted',
          execution: 'unknown',
          fenceRef: null,
          outcomeRef: null,
        };
      },
    };
    const agentSetup = createTestAgentSetup();
    const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
    await recordTestNativeRuntimeTarget(coreDb, 'target_setup_fail', {
      deploymentId: 'deployment_setup_fail',
      identityId: 'identity_setup_fail',
      allocationAt: '2026-07-15T00:00:00.000Z',
      readyAt: '2026-07-15T00:00:01.000Z',
    });
    const executor = new WorkerGovernanceTurnExecutor({
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      coreDb,
      backend: minimalBackend,
      createLaunchId: () => launchId,
      environmentBackend: { kind: 'openshell' },
      readNanoHostEnvironment: nativeStorage.value.owner.readSnapshot,
      commitNanoHostCloseout: nativeStorage.value.owner.classifyRecovery,
    });
    let failure: unknown = null;
    try {
      await executor.startTurn(store, turn.id, 'Fail worker setup', {
        attemptId,
        launchId,
        sandboxBindingRef,
        agentSetup,
        requestId,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      });
    } catch (error) {
      failure = error;
    } finally {
      closeTestCoreDb(coreDb);
    }

    const durableStore = new FsStore({ dataRoot });
    const durableTurn = durableStore.getTurnById(turn.id);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('worker setup failed after session creation');
    expect(durableTurn).toMatchObject({
      agentId: 'agent_codex_host',
      agentProfileId: 'default',
      status: 'failed',
    });
    expect(durableStore.getTurnLineage(durableTurn)?.launchId).toBe(launchId);
    expect(
      durableStore.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed')
    ).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ stopReason: 'error' }),
      }),
    ]);
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
