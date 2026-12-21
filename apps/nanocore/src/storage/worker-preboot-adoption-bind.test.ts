// Contract: docs/core/sandbox.md and docs/core/runtime-model.md: pre-boot claimed participants
// are inspected while the successor stays queued, stale storage selection or epoch changes refuse
// adoption/BIND, cross-DB replay retains one exact T1, mismatch pins only the original, boot pins
// only actively occupied runs, and unready RuntimeTarget preserves claimed predecessors.
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker as NativeWorker } from 'node:worker_threads';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { getWorkerBackendSession } from '../runtime/worker-backend-sessions.js';
import { WorkerGovernanceCapacityUnavailableError } from '../runtime/worker-governance-backend.js';
import { getWorkerStorageBindingForSandbox } from '../runtime/worker-storage-bindings.js';
import {
  mutateAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  transitionTestNativeRuntimeTargetFields,
} from '../test-support/native-environment.js';
import {
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { setTestNanoHostSandboxSlots } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { withStockNanoHostStopPeer } from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openWorkspaceReadDb } from './db.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from './lifecycle-commit-p03.js';
import { SandboxTurnAdmissionSchema } from './sandbox-turn-admission-codecs.js';

beforeEach(() => {
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
  });
});

describe('worker pre-boot adoption, BIND, and boot busy-pinning', () => {
  async function arrangePrebootRestart(
    adoptionPoll: 'exact' | 'first-mismatch' | 'repeat-mismatch',
    observeAdoptionFirstPoll?: (reply: { status: number; body: string }) => void,
    places?: number,
    afterAdoptionReceipt?: () => Promise<void>
  ) {
    const coreDb = await createNativeFactoryCoreDb('openkit-preboot-adoption-');
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const freshManifest = createTestAgentSetup({
      agentId: 'agent_codex_fresh_slot',
      imageRef: `sha256:${'c'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    await admitTestNativeEnvironmentForRoot(coreDb, freshManifest);
    const config = loadRuntimeConfig(coreDb.dataRoot);
    const options = {
      adoptionPoll,
      ...(observeAdoptionFirstPoll ? { observeAdoptionFirstPoll } : {}),
      ...(afterAdoptionReceipt ? { afterAdoptionReceipt } : {}),
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          ...config,
          ...(places
            ? {
                openKitConfig: {
                  ...config.openKitConfig,
                  nanohost: { ...config.openKitConfig.nanohost, maxActiveTurnsPerSandbox: places },
                },
              }
            : {}),
          agentManifests: [manifest, freshManifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Preboot adoption proof',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
    };
    const makeEntry = async (
      seed: string,
      freshThreadId?: string,
      selectedStorage?: Parameters<typeof createTestQueueEntry>[1]['workerStorageChoice']
    ) => {
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:d17:${seed}`,
        requestId: testEntityId('tu', `d17-request-${seed}`).slice(3),
        requestedAgentId: freshThreadId ? freshManifest.id : manifest.id,
        workspaceId,
        threadId: freshThreadId ?? DEMO_THREAD_ID,
        turnId: testEntityId('tu', `d17-turn-${seed}`),
        ...(freshThreadId
          ? { workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null } }
          : selectedStorage
            ? { workerStorageChoice: selectedStorage }
            : {}),
        text: `Use the ${seed} binding.`,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      return entry;
    };
    const launchId = testEntityId('launch', 'd17-original-session');
    const firstAttemptId = testEntityId('attempt', 'd17-original-attempt');
    const first = await createNativeTaskAdmissionFixture(coreDb, store, options);
    onTestFinished(async () => {
      await first.restore();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const original = await first.admitTurn(await makeEntry('original'), {
      attemptId: firstAttemptId,
      launchId,
      candidateLaunchId: launchId,
    });
    onTestFinished(original.cleanup);
    await original.complete();
    const originalAnchor = await readAdmittedBackendSession(coreDb, firstAttemptId);
    expect(originalAnchor?.originalPlacement).toBeDefined();
    await first.restore();
    const restarted = await createNativeTaskAdmissionFixture(coreDb, store, options, first.outside);
    onTestFinished(async () => {
      await restarted.restore();
    });
    return {
      coreDb,
      store,
      workspaceId,
      originalAnchor,
      firstAttemptId,
      launchId,
      makeEntry,
      restarted,
    };
  }

  it('a pre-boot Claimed member is inspected while the successor is Queued and BIND reuses its place', async () => {
    const polls: Array<{
      response: { status: number; body: string };
      turnStatus: string;
      t1: unknown;
    }> = [];
    let readCut!: () => { turnStatus: string; t1: unknown };
    const f = await arrangePrebootRestart(
      'exact',
      (response) => polls.push({ response, ...readCut() }),
      1
    );
    const entry = await f.makeEntry('successor-t1');
    const attemptId = testEntityId('attempt', 'd17-successor-t1');
    readCut = () => {
      const db = openWorkspaceReadDb(f.coreDb.dataRoot, f.workspaceId);
      try {
        return {
          turnStatus: f.store.getTurnById(entry.turnId).status,
          t1: readDurableOriginalCommitByRequestId(db.sqlite, entry.turnId),
        };
      } finally {
        db.sqlite.close();
      }
    };
    const original = f.originalAnchor!.originalPlacement!;
    const census = async () => {
      const snapshot = await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.prebind-census', [
        { sandboxBindingRef: f.originalAnchor!.sandboxBindingRef },
      ]);
      if (!snapshot || snapshot.sandbox.sandboxRuntimeId !== original.incarnationId)
        throw new Error('The retained pre-boot Sandbox census is unavailable.');
      const adoption = readTestEvidence(
        f.coreDb,
        (sqlite) =>
          sqlite
            .prepare(
              'SELECT adoption_boot_id AS boot FROM sandbox_runtime_records WHERE sandbox_runtime_id=?'
            )
            .get(original.incarnationId) as { boot: string | null } | undefined
      );
      return {
        sandbox: {
          epoch: snapshot.sandbox.physicalEpoch,
          revision: snapshot.sandbox.membershipRevision,
          places: snapshot.sandbox.maxActiveTurns,
          boot: adoption?.boot ?? null,
        },
        members: snapshot.rows.map((row) => ({
          id: row.participantId,
          state: row.participantState,
        })),
      };
    };
    const before = await census();
    expect(before.sandbox).toMatchObject({ epoch: original.originalEpoch, places: 1, boot: null });
    expect(before.members).toMatchObject([{ state: 'claimed' }]);
    const firstRun = await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.core-workspace-run', [
      f.workspaceId,
      { attemptId: f.firstAttemptId, mode: 'preflight' },
    ]);
    expect(firstRun?.durable).toMatchObject({
      attemptId: f.firstAttemptId,
      incarnationId: original.incarnationId,
      participantId: before.members[0]!.id,
    });
    const successor = await f.restarted.admitTurn(entry, {
      attemptId,
      launchId: f.launchId,
      candidateLaunchId: testEntityId('launch', 'd17-successor-t1-alternate'),
    });
    onTestFinished(successor.cleanup);
    expect(polls).toHaveLength(1);
    expect
      .soft(polls[0])
      .toMatchObject({ turnStatus: 'pending', t1: null, response: { status: 200 } });
    const inspect = JSON.parse(polls[0]!.response.body);
    expect(inspect.operation).toBe('session.inspect');
    expect(inspect.runOccurrenceId ?? null).toBeNull();
    expect(inspect.body).not.toHaveProperty('runOccurrenceId');
    const after = await census();
    expect(after.sandbox).toMatchObject({ ...before.sandbox, boot: expect.any(String) });
    expect(after.members).toMatchObject([{ id: before.members[0]!.id, state: 'claimed' }]);
    const bind = readTestEvidence(f.coreDb, (sqlite) =>
      readDurableOriginalCommitByKey(
        sqlite,
        `participant-bind:${before.members[0]!.id}:${attemptId}`
      )
    );
    expect.soft(bind).toMatchObject({ requestId: attemptId, committedState: 'Claimed' });
    if (bind) {
      expect(JSON.parse(bind.intentJson)).toMatchObject({
        participantId: before.members[0]!.id,
        turnId: entry.turnId,
        sandboxRuntimeId: original.incarnationId,
        runOccurrenceId: attemptId,
      });
    }
    expect(readCut()).toMatchObject({ turnStatus: 'running', t1: { edgeId: 'T1' } });
    expect(f.restarted.effects.filter(({ kind }) => kind === 'sandbox.create')).toHaveLength(1);
    expect(f.restarted.effects.filter(({ kind }) => kind === 'sandbox.delete')).toEqual([]);
    await successor.complete();
  });

  it('stale storage selection refuses before inspecting any retained pre-boot member', async () => {
    const f = await arrangePrebootRestart(
      'exact',
      () => {
        throw new Error('The stale storage selection sent a pre-bind inspect.');
      },
      1
    );
    const original = f.originalAnchor!;
    const read = () =>
      readTestEvidence(f.coreDb, (sqlite) => ({
        storage: getWorkerStorageBindingForSandbox({ sqlite }, original),
        sandbox: sqlite
          .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_runtime_id=?')
          .get(original.originalPlacement!.incarnationId),
        members: sqlite
          .prepare(
            'SELECT * FROM sandbox_participants WHERE sandbox_incarnation=? ORDER BY participant_id'
          )
          .all(original.originalPlacement!.incarnationId),
      }));
    const retained = read();
    expect(retained.storage?.state).toBe('attached');
    expect(retained.storage?.currentWorkSlotRef).toBeTruthy();
    const entry = await f.makeEntry('stale-t1', undefined, {
      kind: 'selected',
      purpose: 'work',
      goalId: null,
      taskId: null,
      storageRef: retained.storage!.storageRef,
      expectedRevision: retained.storage!.revision - 1,
      reuseWorkSlotRef: retained.storage!.currentWorkSlotRef!,
    });
    await expect(
      f.restarted.admitTurn(entry, {
        attemptId: testEntityId('attempt', 'd17-stale-t1'),
        launchId: f.launchId,
        candidateLaunchId: testEntityId('launch', 'd17-stale-t1-no-replacement'),
      })
    ).rejects.toThrow();
    expect(f.restarted.adoptionCarriages).toEqual([]);
    expect(f.restarted.effects.filter(({ kind }) => kind === 'sandbox.delete')).toEqual([]);
    expect(read()).toEqual(retained);
    expect(f.store.getTurnById(entry.turnId)).toMatchObject({
      status: 'failed',
      error: { code: 'revision_conflict' },
    });
    const workspace = openWorkspaceReadDb(f.coreDb.dataRoot, f.workspaceId);
    try {
      expect(readDurableOriginalCommitByRequestId(workspace.sqlite, entry.turnId)).toMatchObject({
        edgeId: 'T2',
      });
    } finally {
      workspace.sqlite.close();
    }
  });

  it('an accepted old-Epoch inspect cannot authorize adoption or BIND after a new H2', async () => {
    const nextEpoch = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
    const attemptId = testEntityId('attempt', 'd17-epoch-race');
    let advance!: () => Promise<void>;
    let advanced = false;
    const f = await arrangePrebootRestart('exact', undefined, 1, () => advance());
    const { incarnationId, originalEpoch, targetId } = f.originalAnchor!.originalPlacement!;
    const currentTarget = async () =>
      await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.runtime-target', { targetId });
    const adoption = () =>
      readTestEvidence(f.coreDb, (sqlite) =>
        sqlite
          .prepare(`SELECT adoption_boot_id AS boot, adoption_membership_revision AS revision
        FROM sandbox_runtime_records WHERE sandbox_runtime_id=?`)
          .get(incarnationId)
      );
    const originalMember = readTestEvidence(
      f.coreDb,
      (sqlite) =>
        sqlite
          .prepare('SELECT participant_id FROM sandbox_participants WHERE sandbox_incarnation=?')
          .pluck()
          .get(incarnationId) as string
    );
    advance = async () => {
      expect(f.restarted.adoptionCarriages).toMatchObject([
        { firstStatus: 200, resultStatus: 204 },
      ]);
      expect(adoption()).toEqual({ boot: null, revision: null });
      const old = (await currentTarget())!;
      expect(old.physicalEpoch).toBe(originalEpoch);
      const allocated = await transitionTestNativeRuntimeTargetFields('allocate', f.coreDb, {
        identityId: old.identityId,
        deploymentId: old.deploymentId,
        targetId,
        observedAt: new Date().toISOString(),
      });
      // A rebooted daemon reports an empty census, not the old process on the new Epoch.
      await withStockNanoHostStopPeer(
        f.coreDb,
        { ...allocated, physicalEpoch: nextEpoch },
        async () => {
          expect(await currentTarget()).toMatchObject({
            ready: true,
            physicalEpoch: nextEpoch,
            connectionGeneration: old.connectionGeneration + 1,
          });
          advanced = true;
        }
      );
    };
    const entry = await f.makeEntry('epoch-change');
    const outcome = await f.restarted
      .admitTurn(entry, {
        attemptId,
        launchId: f.launchId,
        candidateLaunchId: testEntityId('launch', 'd17-epoch-race-candidate'),
      })
      .then(
        (admitted) => ({ admitted }),
        (error: unknown) => ({ error })
      );
    if ('admitted' in outcome) onTestFinished(outcome.admitted.cleanup);
    expect(advanced, 'The real replacement H2 must reach Online before checking adoption.').toBe(
      true
    );
    expect(adoption()).toEqual({ boot: null, revision: null });
    expect(
      readTestEvidence(f.coreDb, (sqlite) =>
        readDurableOriginalCommitByKey(sqlite, `participant-bind:${originalMember}:${attemptId}`)
      )
    ).toBeNull();
    const db = openWorkspaceReadDb(f.coreDb.dataRoot, f.workspaceId);
    try {
      // A fresh placement is allowed; no committed T1 can use the old incarnation.
      const t1 = db.sqlite
        .prepare(`SELECT intent_json FROM lifecycle_original_commits
        WHERE edge_id='T1' AND request_id=?`)
        .all(entry.turnId);
      expect(JSON.stringify(t1)).not.toContain(incarnationId);
    } finally {
      db.sqlite.close();
    }
  }, 120_000);

  it('cross-DB replay retains one exact T1 and a delayed older-run report cannot rewrite the Thread', async () => {
    const writer = getControlStoreWorkerClient();
    const journal = writer.journal.bind(writer);
    const firstAttemptId = testEntityId('attempt', 'd17-original-attempt');
    let delayed: Parameters<typeof journal> | undefined;
    const hold = vi.spyOn(writer, 'journal').mockImplementation(async (...args) => {
      if (
        args[1].kind === 'record-sandbox-turn-session' &&
        args[1].reservation.attemptId === firstAttemptId
      ) {
        delayed = args;
        return 'null';
      }
      return journal(...args);
    });
    onTestFinished(() => {
      hold.mockRestore();
    });
    const f = await arrangePrebootRestart('exact', undefined, 1);
    hold.mockRestore();
    const original = f.originalAnchor!;
    const entry = await f.makeEntry('cross-db-replay');
    const attemptId = testEntityId('attempt', 't1-cross-db-replay');
    const successor = await f.restarted.admitTurn(entry, {
      attemptId,
      launchId: f.launchId,
      candidateLaunchId: testEntityId('launch', 't1-cross-db-replay-candidate'),
    });
    onTestFinished(successor.cleanup);
    const workspace = <T>(read: (db: ReturnType<typeof openWorkspaceReadDb>['sqlite']) => T) => {
      const scoped = openWorkspaceReadDb(f.coreDb.dataRoot, f.workspaceId);
      try {
        return read(scoped.sqlite);
      } finally {
        scoped.sqlite.close();
      }
    };
    const t1For = (turnId: string) =>
      workspace((sqlite) => {
        const row = sqlite
          .prepare(`SELECT original_key AS key FROM lifecycle_original_commits
        WHERE edge_id='T1' AND request_id=?`)
          .all(turnId) as { key: string }[];
        expect(row).toHaveLength(1);
        return readDurableOriginalCommitByKey(sqlite, row[0]!.key)!;
      });
    const receipt = t1For(entry.turnId);
    const intent = JSON.parse(receipt.intentJson);
    const reservation = SandboxTurnAdmissionSchema.parse(intent.sandboxAdmission);
    const prior = t1For(original.turnId);
    const previous = SandboxTurnAdmissionSchema.parse(
      JSON.parse(prior.intentJson).sandboxAdmission
    );
    const native = () =>
      readTestEvidence(f.coreDb, (sqlite) => ({
        member: sqlite
          .prepare(`SELECT participant_id, state, run_occurrence_id
        FROM sandbox_participants WHERE sandbox_incarnation=? ORDER BY participant_id`)
          .all(reservation.incarnationId),
        revision: sqlite
          .prepare(`SELECT membership_revision FROM sandbox_runtime_records
        WHERE sandbox_runtime_id=?`)
          .pluck()
          .get(reservation.incarnationId),
        claim: readDurableOriginalCommitByKey(
          sqlite,
          `participant-run:${attemptId}:${reservation.operationId}`
        ),
        previousReport: readDurableOriginalCommitByKey(
          sqlite,
          `participant-run-session:${previous.attemptId}`
        ),
      }));
    const thread = () =>
      workspace(
        (sqlite) =>
          sqlite
            .prepare('SELECT revision, record_json FROM control_threads WHERE id=?')
            .get(entry.threadId) as { revision: number; record_json: string }
      );
    const before = native();
    const beforeThread = thread();
    expect(JSON.parse(beforeThread.record_json).threadBinding).toMatchObject({
      currentRun: attemptId,
    });
    expect(before.member).toEqual([
      {
        participant_id: intent.sandboxParticipantId,
        state: 'claimed',
        run_occurrence_id: attemptId,
      },
    ]);
    expect(before.claim).toMatchObject({ committedState: 'Claimed' });
    expect(before.previousReport).toMatchObject({ committedState: 'SessionReported' });
    const locator = (attempt: string) => ({
      dataRoot: f.coreDb.dataRoot,
      attempt: attempts.requireSchedulerExecutionAttempt(f.coreDb, attempt),
    });
    const replay = (input = reservation) =>
      writer.journal(locator(attemptId), {
        kind: 'admit-sandbox-turn',
        reservation: input,
      });
    expect(JSON.parse(await replay())).toEqual({
      threadRevision: intent.threadRevision,
      turnRevision: intent.turnRevision,
    });
    const changedSession =
      reservation.requestedSession === null ? `sha256:${'d'.repeat(64)}` : null;
    await expect(replay({ ...reservation, requestedSession: changedSession })).rejects.toThrow();
    const { digest } = JSON.parse(before.previousReport!.intentJson) as { digest: string };
    const older = `turn-session-report:${previous.attemptId}`;
    const history = () => workspace((sqlite) => readDurableOriginalCommitByKey(sqlite, older));
    // Reconciliation has already delivered the Native digest. Delayed delivery is an exact replay.
    const recovered = history();
    expect(recovered).toMatchObject({ committedState: 'SessionReported' });
    expect(delayed?.[1]).toEqual({
      kind: 'record-sandbox-turn-session',
      reservation: previous,
      digest,
    });
    await expect(journal(...delayed!)).resolves.toBe('null');
    const retained = history();
    expect(retained).toEqual(recovered);
    expect(JSON.parse(retained!.intentJson)).toMatchObject({
      runId: previous.attemptId,
      sessionRef: `sha256:${digest}`,
    });
    await expect(journal(...delayed!)).resolves.toBe('null');
    await expect(
      journal(delayed![0], {
        kind: 'record-sandbox-turn-session',
        reservation: previous,
        digest: digest === 'e'.repeat(64) ? 'f'.repeat(64) : 'e'.repeat(64),
      })
    ).rejects.toThrow();
    expect(history()).toEqual(retained);
    expect(t1For(entry.turnId)).toEqual(receipt);
    expect(thread()).toEqual(beforeThread);
    expect(native()).toEqual(before);
    expect(f.restarted.executor.launches).toBe(1);
    await successor.complete();
  }, 120_000);

  it.each(['first-mismatch', 'repeat-mismatch'] as const)(
    'a %s pins only the original and admits an independent fresh slot',
    async (adoptionPoll) => {
      const {
        coreDb,
        store,
        workspaceId,
        originalAnchor,
        firstAttemptId,
        launchId,
        makeEntry,
        restarted,
      } = await arrangePrebootRestart(adoptionPoll);
      const { incarnationId, targetId: runtimeTargetId } = originalAnchor!.originalPlacement!;
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        setTestNanoHostSandboxSlots(sqlite, runtimeTargetId, 2)
      );
      const attemptId = testEntityId('attempt', 'd17-refused-warm');
      await expect(
        restarted.admitTurn(await makeEntry('refused-warm'), {
          attemptId,
          launchId,
          candidateLaunchId: testEntityId('launch', 'd17-refused-candidate'),
        })
      ).rejects.toThrow('Native admission returned without its Turn.');
      const slots = () =>
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT
        sandbox_runtime_id AS id, sandbox_binding_ref AS bindingRef, lifecycle_state AS state,
        whole_retirement_pinned AS pinned, adoption_boot_id AS adoption
        FROM sandbox_runtime_records WHERE runtime_target_id=? AND lifecycle_state<>'stopped'
        ORDER BY sandbox_runtime_id`)
            .all(runtimeTargetId)
        );
      const held = {
        id: incarnationId,
        bindingRef: originalAnchor!.sandboxBindingRef,
        state: 'closing',
        pinned: 1,
        adoption: null,
      };
      expect(slots()).toEqual([held]);
      const isRepeat = adoptionPoll === 'repeat-mismatch';
      expect(restarted.adoptionCarriages).toEqual([
        expect.objectContaining(
          isRepeat
            ? { firstStatus: 200, repeatStatus: 200, resultStatus: 204 }
            : { firstStatus: 204 }
        ),
      ]);
      const { harnessInstanceId, operationId, sequence } = restarted.adoptionCarriages[0]!;
      expect(
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT
        operation_state AS state, operation_id AS operationId, next_sequence AS nextSequence
        FROM harness_instance_records WHERE harness_instance_id=?`)
            .get(harnessInstanceId)
        )
      ).toEqual(
        isRepeat
          ? { state: 'settled', operationId, nextSequence: sequence + 1 }
          : { state: 'idle', operationId: null, nextSequence: sequence }
      );
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
        phase: 'closed',
        bindingRef: null,
      });
      const freshThread = await store.createThread(workspaceId, 'Independent D17 selection');
      const freshAttempt = testEntityId('attempt', 'd17-independent-attempt');
      const freshSession = testEntityId('launch', 'd17-independent-session');
      const fresh = await restarted.admitTurn(await makeEntry('independent', freshThread.id), {
        attemptId: freshAttempt,
        launchId: freshSession,
        candidateLaunchId: freshSession,
      });
      onTestFinished(fresh.cleanup);
      const anchor = await readAdmittedBackendSession(coreDb, freshAttempt);
      expect(anchor?.originalPlacement).toMatchObject({
        targetId: runtimeTargetId,
        originalEpoch: originalAnchor!.originPhysicalEpoch,
      });
      expect(anchor?.originalPlacement?.incarnationId).not.toBe(incarnationId);
      expect(slots()).toHaveLength(2);
      expect(slots()).toContainEqual(held);
      expect(await readAdmittedBackendSession(coreDb, firstAttemptId)).toEqual(originalAnchor);
      expect(restarted.effects.filter((effect) => effect.kind === 'sandbox.create')).toHaveLength(
        2
      );
      await fresh.complete();
    }
  );

  it('boot pins an exact live run, not the same Claimed participant after run settlement', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-boot-busy-pin-');
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(coreDb.dataRoot),
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Boot binding fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
    });
    onTestFinished(async () => {
      await native.restore();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const turnId = testEntityId('tu', 'boot-pin-live-run');
    const attemptId = testEntityId('attempt', 'boot-pin-live-run');
    const launchId = testEntityId('launch', 'boot-pin-live-run');
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:boot-pin-live-run',
      requestId: testEntityId('tu', 'boot-pin-live-run-request').slice(3),
      requestedAgentId: manifest.id,
      workspaceId,
      threadId: DEMO_THREAD_ID,
      turnId,
      text: 'Keep the exact native run open.',
      triggerActor: { kind: 'user', id: ownerUserId },
    });
    await publishFactoryAdmission(store, entry);
    const run = await native.admitTurn(entry, {
      attemptId,
      launchId,
      candidateLaunchId: launchId,
    });
    onTestFinished(async () => {
      await run.cleanup();
    });
    const readBack = () =>
      readTestEvidence(coreDb, (sqlite) => {
        const backend = getWorkerBackendSession({ sqlite }, attemptId)!;
        const incarnation = backend.originalPlacement?.incarnationId;
        expect(incarnation).toBeDefined();
        const member = sqlite
          .prepare(`SELECT participant_id AS id, state FROM participant_launches
        WHERE sandbox_incarnation = ? AND launch_id = ?`)
          .get(incarnation, launchId);
        const binding = sqlite
          .prepare(`SELECT occupied_turn_id AS turn, occupied_attempt_id AS attempt
        FROM harness_residency WHERE launch_id = ? AND sandbox_incarnation = ? AND run_occurrence_id = ?`)
          .get(launchId, incarnation, attemptId);
        return { incarnation, member, binding, image: sqlite.serialize() };
      });
    const boot = async (cut: ReturnType<typeof readBack>) => {
      // Reopen an exact stopped Native image on disk so SQLite can open its WAL-mode header.
      const root = mkdtempSync(join(tmpdir(), 'boot-pin-image-'));
      const path = join(root, 'nanohost.sqlite');
      writeFileSync(path, cut.image);
      // The pin operation now writes through a native product writer. Run it on a real
      // Worker against the stopped image, without changing the Main-thread guard.
      const worker = new NativeWorker(
        `
        const { workerData: cut, parentPort: reply } = require('node:worker_threads');
        const Sqlite = require(cut.databaseModule);
        import(cut.owner).then(({ pinBusySurvivingSandboxesAtBootInTransaction: pin }) => {
          const db = new Sqlite(cut.path, { fileMustExist: true });
          try {
            const pinned = db.transaction(() => pin(db, { timestamp: new Date().toISOString() })).immediate();
            const sandbox = db.prepare('SELECT lifecycle_state AS state, whole_retirement_pinned AS pinned FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?').get(cut.incarnation);
            reply.postMessage({ pinned, sandbox });
          } finally {
            db.close();
          }
        });
      `,
        {
          eval: true,
          workerData: {
            path,
            incarnation: cut.incarnation,
            databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
            owner: join(
              tmpdir(),
              'nanocore-worker',
              'dist',
              'storage',
              'sandbox-allocation-native.js'
            ),
          },
        }
      );
      try {
        const [result] = await once(worker, 'message');
        return result;
      } finally {
        await worker.terminate();
        rmSync(root, { recursive: true, force: true });
      }
    };
    expect(store.getTurnById(turnId).status).toBe('running');
    const busy = readBack();
    expect(busy.member).toMatchObject({ id: expect.any(String), state: 'claimed' });
    expect(busy.binding).toEqual({ turn: turnId, attempt: attemptId });
    expect(await boot(busy)).toEqual({
      pinned: [busy.incarnation],
      sandbox: { state: 'closing', pinned: 1 },
    });
    await run.complete();
    const idle = readBack();
    expect(idle.incarnation).toBe(busy.incarnation);
    expect(idle.member).toEqual(busy.member);
    expect(idle.binding).toEqual({ turn: null, attempt: null });
    expect(await boot(idle)).toEqual({ pinned: [], sandbox: { state: 'open', pinned: 0 } });
  });

  it('does not close a predecessor or acquire a lease while RuntimeTarget is unready', async () => {
    const { coreDb, store, launchId, firstAttemptId, originalAnchor, restarted, makeEntry } =
      await arrangePrebootRestart('exact');
    const entry = await makeEntry('unready');
    const turn = store.getTurnById(entry.turnId);
    const readResident = () =>
      readTestEvidence(coreDb, (sqlite) =>
        sqlite
          .prepare(`SELECT r.participant_state, r.run_occurrence_id, r.native_handle_state,
        r.occupied_turn_id, h.operation_state, h.next_sequence
        FROM harness_residency r JOIN harness_instance_records h USING (harness_instance_id)
        WHERE r.launch_id=? AND r.workspace_id=? AND r.thread_id=?`)
          .get(launchId, entry.workspaceId, entry.threadId)
      );
    const before = readResident();
    expect(before).toMatchObject({
      participant_state: 'claimed',
      run_occurrence_id: firstAttemptId,
      occupied_turn_id: null,
    });
    const target = (await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
      targetId: originalAnchor!.runtimeTargetId!,
    }))!;
    await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
      targetId: target.targetId,
      identityId: target.identityId,
      deploymentId: target.deploymentId,
      observedAt: new Date().toISOString(),
    });
    const effects = restarted.effects.length;
    await expect(
      restarted.executor.prepareLaunchForTurn!(store, {
        agentSetup: createTestAgentSetup({
          imageRef: `sha256:${'a'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }),
        freshLaunchId: testEntityId('launch', 'unready-candidate'),
        requestId: entry.requestId,
        turn,
        turnInput: turn.input,
        workspaceRoots: [],
      })
    ).rejects.toBeInstanceOf(WorkerGovernanceCapacityUnavailableError);
    expect(readResident()).toEqual(before);
    expect(restarted.effects).toHaveLength(effects);
    expect(attempts.listSchedulerExecutionAttemptsByTurnId(coreDb, entry.turnId)).toEqual([]);
  });
});
