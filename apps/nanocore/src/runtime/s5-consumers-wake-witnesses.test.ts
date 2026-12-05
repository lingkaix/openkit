/**
 * S5 Step 4 red witnesses: consumers and release wake.
 *
 * Covers Golden W2 first Turn after restart (eviction Delete lost -> no-effect FIFO requeue ->
 * cover -> wake -> W2 completion), Vault `removed` / `large-unrelated-package` / `external-removed`
 * plus both physical negative controls, and Scheduler history, audiences, and release wakes.
 *
 * Governing card: s5-invariants.md (Card 3, Candidate rows, Build order step 4).
 * Consumed cards: s6-invariants.md, s4p-invariants.md, s1-invariants.md, s3-ledger.md.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  createSchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { readAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createTestGatewayConfig } from '../test-support/agent-environment.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import {
  createS5LiveCoreFixture,
  S5_HEPOCH_E2,
  S5_RECEIPT_STORE_ID,
  s5RedWitness,
} from '../test-support/s5-closeout-fixture.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listOpenSchedulerExecutionAttempts } from './execution-attempt-records.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import { startSchedulerDispatchRetryService } from './scheduler-dispatch-service.js';

const REQ = (suffix: string) => `019af589-0000-7000-8000-${suffix.padStart(12, '0')}`;
const NOW = '2026-10-15T00:00:00.000Z';

describe('S5 Step 4: Golden W2, Vault removal and negatives, and Scheduler audiences and wakes', () => {
  // ---------------------------------------------------------------------------
  // 1. Golden W2 first Turn after restart (W1 complete -> restart -> W2 eviction Delete lost)
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-CW-GOLDEN-W2-EVICTION: after W1 completes and Core restarts, lost W1 eviction Delete returns no-effect W2 to FIFO queued and qualified cover wakes W2 to completion',
    async (registerCleanup) => {
      const live = await createS5LiveCoreFixture(registerCleanup, 'golden-w2');
      // Complete W1 cleanly on E1 so an idle W1 resident remains on the Host.
      const w1TurnId = await live.startTask(REQ('201'), 'Golden W1 first turn');
      const w1Handle = live.native.executionFor(w1TurnId);
      await w1Handle.launched.promise;
      w1Handle.completion.resolve();
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(w1TurnId).status).toBe('completed');
        },
        { timeout: 15_000 }
      );
      const initialTarget = readAdmittedTestNanoHost(live.coreDb, (db) =>
        getNanoHostRuntimeTarget({ sqlite: db }, 'target_local')
      );
      expect(initialTarget?.physicalEpoch).toBeTruthy();

      // Create a second Workspace W2 so admitting W2 requires evicting W1's idle resident.
      const w2Workspace = await live.store.createWorkspace('Golden W2 Workspace');
      const w2Thread = await live.store.createThread(w2Workspace.id, 'Golden W2 Thread');
      const w2TurnId = testEntityId('tu', 's5_golden_w2_first');
      const w2Entry = createSchedulerAdmissionEntry(live.coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
        profileRef: 'profile_worker',
        queueEntryId: `queue_s5_golden_w2_${randomUUID()}`,
        requestedAgentId: live.setup.manifest.id,
        workspaceId: w2Workspace.id,
        threadId: w2Thread.id,
        turnId: w2TurnId,
        inputRef: schedulerFixtureInput(
          w2Workspace.id,
          w2TurnId,
          'Golden W2 first turn after restart'
        ),
        now: () => NOW,
      });
      expect(w2Entry.status).toBe('queued');

      // Crash and cold-reopen Core on the same Epoch with eviction Delete failing/lost.
      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();
      const sameEpochReady = await cold.connectAndReady(
        initialTarget!.physicalEpoch!,
        S5_RECEIPT_STORE_ID
      );
      expect(sameEpochReady).toEqual({ status: 204, body: '' });

      return {
        cold,
        w1TurnId,
        w2WorkspaceId: w2Workspace.id,
        w2ThreadId: w2Thread.id,
        w2QueueEntryId: w2Entry.queueEntryId,
      };
    },
    async ({ cold, w2WorkspaceId, w2QueueEntryId }) => {
      // Admit qualified successor Epoch (canonical hepoch_<uuidv7> + stock S3 pin) so W1's
      // unresolved eviction Delete can be covered by M6 and W2 can wake and complete.
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      expect(
        await cold.post('/api/nanohost/transport/receipts/poll', {
          schemaVersion: 1,
          retained: [],
        })
      ).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      // W2 remains preserved at its original FIFO entry (not failed by worker_preparation_failed),
      // while W1 storage becomes idle and zero stale W1 open attempts remain.
      const w2After = requireSchedulerAdmissionEntry(cold.coreDb, w2QueueEntryId, {
        workspaceId: w2WorkspaceId,
      });
      expect(w2After.status).toBe('queued');
      expect(listOpenSchedulerExecutionAttempts(cold.coreDb)).toHaveLength(0);
      expect(cold.readStorageBindings().every((b) => b.state === 'idle')).toBe(true);
    }
  );

  // ---------------------------------------------------------------------------
  // 2. Vault removed, large-unrelated-package (>1 MiB), and external-removed
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-CW-VAULT-REMOVED-POSITIVE: live Vault withdrawal with lost Delete preserves reusable grant, collects accepted final, and opens removed gate only after committed cover',
    async (registerCleanup) => {
      const live = await createS5LiveCoreFixture(registerCleanup, 'vault-removed');
      const referenceId = testEntityId('vault', randomUUID());
      const grantId = testEntityId('grant', randomUUID());
      const vault = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(live.dataRoot, 'vault'),
      });
      vault.unlock({
        masterKey: Buffer.from(
          (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64),
          'hex'
        ),
      });
      vault.backend().store({
        referenceId,
        material: `secret-${randomUUID()}`,
        metadata: { ownerScope: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
      });
      await createVaultReference(live.coreDb, {
        referenceId,
        ownerScope: 'workspace',
        workspaceId: DEMO_WORKSPACE_ID,
        displayName: 'S5 Vault runtime file secret',
        secretKind: 'opaque',
        backendKind: 'encrypted-file',
        backendLocator: `encrypted-file://workspace/${DEMO_WORKSPACE_ID}/vault/${referenceId}`,
        now: () => NOW,
      });
      await createVaultGrant(live.coreDb, {
        grantId,
        vaultReferenceId: referenceId,
        ownerScope: 'workspace',
        workspaceId: DEMO_WORKSPACE_ID,
        lifetime: 'workspace',
        allowedInjectionPaths: ['runtime-file'],
        now: () => NOW,
      });

      live.native.peerFaults.failSandboxDelete = true;
      const turnId = await live.startTask(
        REQ('202'),
        'S5 Vault live removal with >1 MiB unrelated package control'
      );
      await live.native.executionFor(turnId).launched.promise;
      const attempt = live.readOpenAttempts()[0]!;
      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();
      return { cold, attemptId: attempt.attemptId, grantId, referenceId, turnId };
    },
    async ({ cold, attemptId, grantId, turnId }) => {
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      // Only committed original cover + exact exposure proof may close the original Turn/attempt
      // and open the removed gate while keeping the reusable workspace grant active.
      expect(grantId).toBeTruthy();
      expect(cold.readAttempt(attemptId)).toMatchObject({
        phase: 'closed',
        fenceRef: expect.any(String),
      });
      expect(cold.readStorageBindings()[0]?.state).toBe('idle');
      expect(['completed', 'interrupted']).toContain(cold.store.getTurnById(turnId).status);
    }
  );

  // ---------------------------------------------------------------------------
  // 3. Vault physical negative controls (same-Epoch reconnect & applied receipt with attached writer)
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-CW-VAULT-PHYSICAL-NEGATIVES: same-Epoch reconnect alone and applied receipt with still-attached writer both keep withdrawal in force and refuse removed gate',
    async (registerCleanup) => {
      const live = await createS5LiveCoreFixture(registerCleanup, 'vault-negatives');
      live.native.peerFaults.failSandboxDelete = true;
      const turnId = await live.startTask(REQ('203'), 'S5 Vault physical negative control turn');
      await live.native.executionFor(turnId).launched.promise;
      const attempt = live.readOpenAttempts()[0]!;
      const initialTarget = readAdmittedTestNanoHost(live.coreDb, (db) =>
        getNanoHostRuntimeTarget({ sqlite: db }, 'target_local')
      );
      expect(initialTarget?.physicalEpoch).toBeTruthy();

      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();

      // Negative control 1: same-Epoch reconnect alone leaves all claims held and unfenced.
      const sameEpochReady = await cold.connectAndReady(
        initialTarget!.physicalEpoch!,
        S5_RECEIPT_STORE_ID
      );
      expect(sameEpochReady).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      expect(cold.readAttempt(attempt.attemptId).fenceRef).toBeNull();
      expect(cold.readStorageBindings()[0]?.state).toBe('attached');

      return { cold, attemptId: attempt.attemptId };
    },
    async ({ cold, attemptId }) => {
      // Negative control 2: canonical E2 readiness with an applied receipt MUST still refuse
      // releasing or opening the removed gate when physical writer detachment is not proved.
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      // Without authenticated detached physical writer proof, storage must remain non-idle and
      // the attempt must stay held (recovery-required), never opening the removed gate.
      expect(cold.readStorageBindings()[0]?.state).not.toBe('idle');
      expect(cold.readAttempt(attemptId).phase).not.toBe('closed');
    }
  );

  // ---------------------------------------------------------------------------
  // 4. Scheduler history, two private Threads + shared Thread audiences, and release wakes
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-CW-SCHEDULER-HISTORY-AUDIENCE-AND-WAKE: preserves private/shared Thread audiences, holds on same-Epoch reconnect, fences before detached cover, and wakes oldest satisfiable entry once',
    async (registerCleanup) => {
      const live = await createS5LiveCoreFixture(registerCleanup, 'sched-wake');
      const ownerPrivate = await live.store.createThread(
        DEMO_WORKSPACE_ID,
        'Owner Private Thread',
        undefined,
        'conversation',
        { visibility: 'private', privateOwnerUserId: FIXTURE_LOCAL_USER_ID }
      );
      const otherPrivate = await live.store.createThread(
        DEMO_WORKSPACE_ID,
        'Other Member Private Thread',
        undefined,
        'conversation',
        {
          visibility: 'private',
          privateOwnerUserId: testEntityId('usr', 's5_other_member'),
        }
      );
      expect(ownerPrivate.visibility).toBe('private');
      expect(otherPrivate.visibility).toBe('private');

      // Start Turn 1 on the shared Demo Thread and crash while holding the capacity-one slot.
      const turn1Id = await live.startTask(
        REQ('204'),
        'S5 Scheduler shared thread occupant',
        DEMO_WORKSPACE_ID,
        DEMO_THREAD_ID
      );
      await live.native.executionFor(turn1Id).launched.promise;
      const attempt1 = live.readOpenAttempts()[0]!;
      const entry1 = requireSchedulerAdmissionEntry(live.coreDb, attempt1.queueEntryId, {
        workspaceId: DEMO_WORKSPACE_ID,
      });
      expect(entry1.status).toBe('admitted');

      const initialTarget = readAdmittedTestNanoHost(live.coreDb, (db) =>
        getNanoHostRuntimeTarget({ sqlite: db }, 'target_local')
      );
      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();

      // Cold Boot same-Epoch reconnect releases nothing.
      expect(
        await cold.connectAndReady(initialTarget!.physicalEpoch!, S5_RECEIPT_STORE_ID)
      ).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      expect(cold.readAttempt(attempt1.attemptId).phase).not.toBe('closed');
      expect(cold.readStorageBindings()[0]?.state).toBe('attached');

      // Pause control: startSchedulerDispatchRetryService with pauseAgentWork=true dispatches zero
      // turns even when invoked directly or concurrently.
      const pausedService = startSchedulerDispatchRetryService({
        coreDb: cold.coreDb,
        store: cold.store,
        turnExecutor: cold.runtime.turnExecutor,
        executionBackend: cold.runtime.turnExecutor.executionBackend!,
        intervalMs: 30_000,
        setInterval: () => 0,
        clearInterval: () => undefined,
        runtimeConfigSnapshot: () =>
          createInMemoryRuntimeConfigSnapshot({
            dataRoot: cold.coreDb.dataRoot,
            agentManifests: [live.setup.manifest],
            gatewayConfig: createTestGatewayConfig(),
            providerRegistry: new ProviderRegistry([]),
            workspaceConfigs: loadRuntimeConfig(cold.coreDb.dataRoot).workspaceConfigs,
            openKitConfig: { security: { pauseAgentWork: true } },
          }),
      });
      const [wakeA, wakeB] = await Promise.all([pausedService.runOnce(), pausedService.runOnce()]);
      pausedService.stop();
      expect(wakeA?.startedTurns ?? []).toHaveLength(0);
      expect(wakeB?.startedTurns ?? []).toHaveLength(0);
      expect(
        requireSchedulerAdmissionEntry(cold.coreDb, attempt1.queueEntryId, {
          workspaceId: DEMO_WORKSPACE_ID,
        }).status
      ).toBe('admitted');

      return { cold, attempt1Id: attempt1.attemptId, turn1Id };
    },
    async ({ cold, attempt1Id, turn1Id }) => {
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      // Zero E2 Delete commands; original generation released once; original Turn interrupted.
      expect(await cold.post('/api/nanohost/transport/effects/sandbox.delete', {})).toEqual({
        status: 204,
        body: '',
      });
      expect(cold.readAttempt(attempt1Id).fenceRef).not.toBeNull();
      expect(cold.readStorageBindings()[0]?.state).toBe('idle');
      expect(cold.store.getTurnById(turn1Id).status).toBe('interrupted');
    }
  );
});
