// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import {
  createNanoHostEffectRequest,
  stableNanoHostEffectJson,
} from './nanohost-effect-identity.js';
import { createNanoHostSessionDispatch } from './nanohost-session-dispatch.js';
import * as storageRecords from './worker-storage-binding-records.js';
import {
  getWorkerStoragePlacement,
  prepareWorkerStorageContributor,
  projectWorkerStorageReservation,
} from './worker-storage-binding-records.js';

/** Exact-attempt Native COMMIT barrier; all fields are test-local and non-persistent. */
const placementCommit = vi.hoisted(() => ({
  enabled: false,
  attempt: new SharedArrayBuffer(128),
  // Armed, COMMIT phase, permit COMMIT.
  gate: new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT),
}));

// Keep the admitted host, SQLite and replies real; the barrier selects only the named COMMIT.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { pathToFileURL } = await import('node:url');
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        if (!placementCommit.enabled) {
          super(filename, options);
          return;
        }
        if (options?.eval) throw new Error('Native fixture requires the real module entry.');
        super(
          `
          const {workerData} = require('node:worker_threads');
          if (workerData.commitEnabled) {
            const Database = require(workerData.databaseModule);
            const exec = Database.prototype.exec;
            const gate = new Int32Array(workerData.commitGate);
            const attempt = () => Buffer.from(workerData.commitAttempt).toString('ascii').replace(/\\0+$/, '');
            Database.prototype.exec = function(sql) {
              const selected = Atomics.load(gate, 0) === 1 && /^COMMIT$/i.test(sql) &&
                this.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sandbox_runtime_records'").get() &&
                this.prepare('SELECT 1 FROM sandbox_runtime_records WHERE create_attempt_id = ?').get(attempt());
              if (selected) {
                Atomics.store(gate, 1, 1);
                Atomics.wait(gate, 2, 0);
              }
              return exec.call(this, sql);
            };
          }
          import(workerData.entry);
        `,
          {
            ...options,
            eval: true,
            workerData: {
              entry: typeof filename === 'string' ? pathToFileURL(filename).href : filename.href,
              commitEnabled: placementCommit.enabled,
              commitGate: placementCommit.gate,
              commitAttempt: placementCommit.attempt,
              databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
            },
          }
        );
      }
    },
  };
});

/** Actual FULL acknowledgements, not reconstructed binding equality, gate the receiver on this pin. */
it.each([
  'first',
  'queued',
  'expired before first write',
  'poller loses authority',
  'native busy before first write',
  'review busy status',
  'review busy beforeDelivery',
  'review busy assertOwner',
  'native result',
  'other result connection',
  'stale result generation',
  'aborted result producer',
  'expired result producer',
  'review repeated live success',
  'review repeated late success',
  'review repeated failure',
  'Create failure result',
  'review consumer retry',
  'review direct exclusion',
  'review queued exclusion',
  'result-only Create',
  'result-only Create failure result',
  'result-only failure without placement',
  'result-only failure after readiness conflict',
  'result-only contradictory receipts in flight',
  'non-Create result',
  'readback',
  'missing',
  'stale',
  'missing placement',
  'wrong address',
  'wrong namespace',
  'ambiguous census',
  'claim changes after enqueue',
] as const)('C1 native reservation to exact physical receiver: %s', async (change) => {
  const root = mkdtempSync(join(tmpdir(), 'c1-reservation-carriage-'));
  const coreDb = openCoreDb(root);
  applyMigrations(coreDb);
  placementCommit.enabled =
    change === 'native busy before first write' || change.startsWith('review busy');
  new Int32Array(placementCommit.gate).fill(0);
  new Uint8Array(placementCommit.attempt).fill(0);
  const { value: nativeStorage } = await openAdmittedTestNanoHost(coreDb);
  const identityId = 'c1-host';
  const targetId = identityId;
  const deploymentId = readDataRootLayoutMarker(root).deploymentId;
  const physicalEpoch = testEntityId('hepoch', 'c1-origin');
  const allocation = {
    kind: 'allocate' as const,
    identityId,
    deploymentId,
    targetId,
    observedAt: new Date().toISOString(),
  };
  await transitionAdmittedNanoHostRuntimeTarget(nativeStorage, allocation);
  const authority = createNanoHostTransportSessionAuthority();
  const received: unknown[] = [];
  const dispatch = createNanoHostSessionDispatch({
    coreDb,
    sessionAuthority: authority,
    effectHandler: async (request) => {
      received.push(request);
      return { state: 'created' };
    },
  });
  let captured = Promise.withResolvers<object>();
  const server = createServer((request, response) => {
    captured.resolve(readNanoHostPhysicalConnectionContext(request)!);
    response.end();
  });
  let client: ReturnType<typeof connect> | undefined;
  let successorClient: ReturnType<typeof connect> | undefined;
  let pendingAbort: AbortController | undefined;
  let restoreCensus: (() => void) | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture receiver.');
    client = connect(`http://127.0.0.1:${address.port}`);
    const probe = client.request({ ':path': '/' });
    probe.resume();
    probe.end();
    const physical = await captured.promise;
    authority.admit({ physicalConnection: physical, identityId, connectionGeneration: 1 });
    const provider = {
      providerGatewayRef: `sha256:${'a'.repeat(64)}`,
      providerWorkspace: 'default',
      providerMappingVersion: 1 as const,
      createPrincipalRef: `sha256:${'b'.repeat(64)}`,
    };
    const target = { coreDb, nativeStorage, identityId, deploymentId, targetId };
    await dispatch.readiness!(
      physical,
      Buffer.from(JSON.stringify({ physicalEpoch, ...provider })),
      target
    );
    const workspaceId = testEntityId('ws', 'c1-workspace');
    const userId = ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const workspace = openWorkspaceDb(root, workspaceId);
    applyScopedMigrations(workspace);
    workspace.sqlite.close();
    const entry = await createTestQueueEntry(coreDb, {
      workspaceId,
      threadId: testEntityId('th', 'c1-thread'),
      backendId: 'nanohost',
      queueEntryId: 'queue-c1',
      requestedAgentId: 'agent_worker',
      text: 'Admit the original C1 Create.',
      triggerActor: { kind: 'user', id: userId },
      turnId: testEntityId('tu', 'c1-turn'),
    });
    const attempt = createSchedulerExecutionAttempt(coreDb, {
      entry,
      preparationInput: { admission: entry },
    });
    const facts = {
      kind: 'create-and-reserve' as const,
      agentSessionId: testEntityId('as', 'c1-session'),
      deploymentId,
      expectedRevision: 1,
      runtimeTargetId: targetId,
      storageRef: testEntityId('wst', 'c1-volume'),
      workspaceId,
      threadId: entry.threadId,
      responsibleUserId: userId,
      purpose: 'work' as const,
      now: new Date().toISOString(),
      layout: {
        family: 'openkit-worker',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/workspace' }],
      },
    };
    const storage = projectWorkerStorageReservation(
      { storageRef: facts.storageRef, workspaceId, attachmentGeneration: 0, targets: [] },
      facts.layout
    ).storage;
    const prepared = createNanoHostEffectRequest(
      {
        backendSessionId: 'nh-0123456789abcdef-0123456789abcdef',
        packageSnapshotId: 'original-package',
      },
      attempt.attemptId,
      'sandbox.create',
      {
        credentialBindings: [],
        environment: {},
        imageDigest: `sha256:${'c'.repeat(64)}`,
        policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
        storage,
      }
    );
    const contributor = prepareWorkerStorageContributor(
      { storageRef: facts.storageRef, workspaceId, contributors: [] },
      { ...facts, authorizeContributor: () => true },
      facts.now,
      1
    );
    const command = {
      ...facts,
      authorizedContributorRefs: [contributor.contributorRef],
      placement: {
        target: {
          identityId,
          deploymentId,
          connectionGeneration: 1,
          originHostEpochId: physicalEpoch,
        },
        createAttemptId: attempt.attemptId,
        createOperationId: prepared.requestId!,
        createPayloadDigest: `sha256:${createHash('sha256').update(stableNanoHostEffectJson(prepared.input)).digest('hex')}`,
        ...provider,
        createDeadline: '2099-01-01T00:00:00.000Z',
        providerRequestUuid: null,
        projection: {
          sandboxBindingRef: 'original-sandbox-binding',
          sandboxIntegrationBindingRef: 'original-integration-binding',
          sandboxCompatibilityKey: `sha256:${'d'.repeat(64)}`,
          imageDigest: `sha256:${'c'.repeat(64)}`,
          environmentClass: 'shared-worker',
          maxOpenSessions: 64,
          maxHarnesses: 8,
          maxActiveTurns: 1,
        },
      },
    };
    const owner = {
      attemptId: attempt.attemptId,
      verifyBeforePost: () =>
        requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
    };
    const first = await nativeStorage.owner.writeStorageReservation(command, owner);
    expect(first.firstCommit).toBe(true);
    const read = nativeStorage.owner.read((sqlite) =>
      getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId })
    );
    expect(read.state).toBe('ready');
    if (read.state !== 'ready') throw new Error('Original placement read unavailable.');
    const placement = read.value;
    expect(placement).not.toBeNull();
    const receipt =
      change === 'readback'
        ? await nativeStorage.owner.writeStorageReservation(command, owner)
        : first;
    if (change === 'readback') {
      expect(receipt.binding).toEqual(first.binding);
      expect(receipt.firstCommit).toBe(false);
    }
    if (change === 'stale')
      await transitionAdmittedNanoHostRuntimeTarget(nativeStorage, allocation);
    if (change === 'ambiguous census') {
      const readActual = storageRecords.listHeldWorkerStoragePlacements;
      // Duplicate only the real committed row at the read boundary; no provider fact or grant is fabricated.
      const observation = vi
        .spyOn(storageRecords, 'listHeldWorkerStoragePlacements')
        .mockImplementation((owner, scope) => {
          const actual = readActual(owner, scope);
          expect(actual).toHaveLength(1);
          return [...actual, ...actual];
        });
      restoreCensus = () => observation.mockRestore();
    }
    const carried = placement ? { ...placement } : null;
    if (carried && change === 'wrong address') carried.providerAddress = 'nh-aaaaaaaaaaaaaaaa';
    if (carried && change === 'wrong namespace')
      carried.providerWorkspace = 'replacement-workspace';
    const request = {
      ...prepared,
      input: {
        ...prepared.input,
        ...(change === 'missing placement' ? {} : { placement: carried }),
      },
      ...(change === 'missing' ? {} : { storageReservation: receipt }),
    };
    const createResult = {
      requestId: prepared.requestId!,
      sandboxId: placement!.providerAddress,
      state: placement!.providerAddress,
      providerNativeId: 'native-id',
      storage,
    };
    const resultOnlyCreateCase = [
      'review consumer retry',
      'review direct exclusion',
      'review queued exclusion',
      'result-only Create',
      'result-only Create failure result',
      'result-only failure without placement',
      'result-only failure after readiness conflict',
      'result-only contradictory receipts in flight',
    ].includes(change);
    if (resultOnlyCreateCase || change === 'non-Create result') {
      const releaseFirstConsumer = Promise.withResolvers<void>();
      const consumeResult = vi.fn(async (..._args: unknown[]) => {
        if (change === 'review consumer retry' && consumeResult.mock.calls.length === 1)
          throw new Error('temporary consumer read failure');
        if (
          change === 'review direct exclusion' ||
          change === 'review queued exclusion' ||
          change === 'result-only contradictory receipts in flight'
        )
          await releaseFirstConsumer.promise;
      });
      const { requestId, ...observed } = createResult;
      if (resultOnlyCreateCase) {
        const expectedRequestId =
          change === 'result-only failure without placement' ? '8'.repeat(64) : requestId;
        const receiptCreateResult = { ...createResult, requestId: expectedRequestId };
        const recoveredDispatch = createNanoHostSessionDispatch({
          coreDb,
          sessionAuthority: authority,
          effectHandler: async () => ({ state: 'created' }),
        });
        const wait = recoveredDispatch.expectResultOnly!([
          {
            kind: 'sandbox.create',
            requestId: expectedRequestId,
            originPhysicalEpoch: physicalEpoch,
            consumeResult,
          },
        ]);
        void wait.catch(() => undefined);
        await recoveredDispatch.readiness!(
          physical,
          Buffer.from(JSON.stringify({ physicalEpoch, ...provider })),
          target
        );
        if (change === 'review consumer retry') {
          await expect(
            recoveredDispatch.result(physical, 'sandbox.create', receiptCreateResult)
          ).rejects.toBeInstanceOf(Error);
          expect(consumeResult).toHaveBeenCalledTimes(1);
          await recoveredDispatch.result(physical, 'sandbox.create', receiptCreateResult);
          expect(consumeResult).toHaveBeenCalledTimes(2);
          await expect(wait).resolves.toEqual({ kind: 'sandbox.create', result: observed });
          return;
        }
        if (change === 'review direct exclusion' || change === 'review queued exclusion') {
          const result = recoveredDispatch.result(physical, 'sandbox.create', receiptCreateResult);
          await vi.waitFor(() => expect(consumeResult).toHaveBeenCalledTimes(1));
          let next = 'pending';
          const call =
            change === 'review direct exclusion'
              ? recoveredDispatch.effect(physical, request)
              : recoveredDispatch.effect(request);
          void call.then(
            () => {
              next = 'accepted';
            },
            (err) => {
              next =
                err.operation === 'sandbox.create' && err.requestId === expectedRequestId
                  ? 'excluded'
                  : 'other';
            }
          );
          await new Promise((resolve) => setImmediate(resolve));
          releaseFirstConsumer.resolve(undefined);
          await result;
          expect(next).toBe('excluded');
          return;
        }
        if (change === 'result-only Create failure result') {
          const failure = { failureCode: 'effect_failed' };
          await recoveredDispatch.result(physical, 'sandbox.create', {
            requestId: expectedRequestId,
            ...failure,
          });
          await expect(wait).rejects.toMatchObject({ status: 500 });
          expect(consumeResult.mock.calls).toEqual([[failure]]);
          return;
        }
        if (change === 'result-only failure without placement') {
          await expect(
            recoveredDispatch.result(physical, 'sandbox.create', {
              requestId: expectedRequestId,
              failureCode: 'effect_failed',
            })
          ).rejects.toMatchObject({ status: 409 });
          expect(consumeResult).not.toHaveBeenCalled();
          return;
        }
        if (change === 'result-only failure after readiness conflict') {
          await expect(
            recoveredDispatch.readiness!(
              physical,
              Buffer.from(
                JSON.stringify({
                  physicalEpoch,
                  ...provider,
                  providerWorkspace: 'contradictory-workspace',
                })
              ),
              target
            )
          ).rejects.toMatchObject({ status: 409 });
          await expect(
            recoveredDispatch.result(physical, 'sandbox.create', {
              requestId: expectedRequestId,
              failureCode: 'effect_failed',
            })
          ).rejects.toMatchObject({ status: 409 });
          expect(consumeResult).not.toHaveBeenCalled();
          return;
        }
        if (change === 'result-only contradictory receipts in flight') {
          const firstSettlement = recoveredDispatch
            .result(physical, 'sandbox.create', receiptCreateResult)
            .then(
              () => null,
              (error: unknown) => error
            );
          await vi.waitFor(() => expect(consumeResult).toHaveBeenCalledTimes(1), {
            timeout: 1000,
          });
          const secondSettlement = recoveredDispatch
            .result(physical, 'sandbox.create', {
              ...receiptCreateResult,
              providerNativeId: 'different-native',
            })
            .then(
              () => null,
              (error: unknown) => error
            );
          try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(consumeResult).toHaveBeenCalledTimes(1);
          } finally {
            releaseFirstConsumer.resolve(undefined);
          }
          const secondOutcome = await secondSettlement;
          expect(secondOutcome).toMatchObject({ status: 409 });
          expect(await firstSettlement).toBeNull();
          const { requestId: _receiptCorrelation, ...receiptObserved } = receiptCreateResult;
          await expect(wait).resolves.toEqual({
            kind: 'sandbox.create',
            result: receiptObserved,
          });
          expect(consumeResult.mock.calls).toEqual([[receiptObserved]]);
          return;
        }
        await expect(
          recoveredDispatch.result(physical, 'sandbox.create', {
            ...receiptCreateResult,
            sandboxId: 'nh-aaaaaaaaaaaaaaaa',
            providerNativeId: '',
          })
        ).rejects.toMatchObject({ status: 409 });
        expect(consumeResult).not.toHaveBeenCalled();
        await recoveredDispatch.result(physical, 'sandbox.create', receiptCreateResult);
        await expect(wait).resolves.toEqual({ kind: 'sandbox.create', result: observed });
        expect(consumeResult.mock.calls).toEqual([[observed]]);
      } else {
        const wait = dispatch.effect({
          kind: 'storage.inspect',
          requestId,
          input: { storageRef: placement!.storageRef, attachmentGeneration: 1 },
          consumeResult,
        });
        expect(await dispatch.poll(physical, 'storage.inspect')).not.toBeNull();
        const result = { state: 'absent', capacity: {} };
        await dispatch.result(physical, 'storage.inspect', { requestId, ...result });
        await expect(wait).resolves.toEqual(result);
        expect(consumeResult.mock.calls).toEqual([[result]]);
      }
      return;
    }
    if (change === 'native busy before first write' || change.startsWith('review busy')) {
      const consumeResult = vi.fn(async (..._args: unknown[]) => {});
      function readOwner() {
        if (nativeStorage.owner.read(() => true).state !== 'ready')
          throw Object.assign(new Error('Native owner busy'), { status: 503 });
      }
      const inspect = change === 'review busy assertOwner';
      const op = inspect ? 'storage.inspect' : 'sandbox.create';
      const pendingEffect = dispatch
        .effect({
          ...(inspect
            ? {
                kind: 'storage.inspect',
                requestId: prepared.requestId!,
                input: { storageRef: placement!.storageRef, attachmentGeneration: 1 },
              }
            : request),
          consumeResult,
          beforeDelivery: () => {
            if (change === 'review busy beforeDelivery') readOwner();
            return () => {
              if (change === 'review busy assertOwner') readOwner();
              if (!owner.verifyBeforePost()) throw new Error('Original attempt ended.');
            };
          },
        })
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const gate = new Int32Array(placementCommit.gate);
      Buffer.from(attempt.attemptId, 'ascii').copy(Buffer.from(placementCommit.attempt));
      Atomics.store(gate, 0, 1);
      const rewrite = nativeStorage.owner.writeStorageReservation(command, owner).then(
        (acknowledgement) => ({ acknowledgement, error: undefined }),
        (error: unknown) => ({ acknowledgement: undefined, error })
      );
      await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(1), { timeout: 5000 });
      expect(nativeStorage.owner.read(() => null).state).not.toBe('ready');
      let busyWrites = 0;
      const busyOutcome = await dispatch
        .poll(
          physical,
          op,
          undefined,
          () => {},
          async (_command, commit) =>
            commit(() => {
              busyWrites += 1;
            })
        )
        .catch((error: unknown) => error);
      expect(busyWrites, 'a busy Native original read must cause zero physical writes').toBe(0);
      Atomics.store(gate, 2, 1);
      Atomics.notify(gate, 2);
      const rewritten = await rewrite;
      expect(rewritten.error).toBeUndefined();
      expect(rewritten.acknowledgement?.firstCommit).toBe(false);
      expect(rewritten.acknowledgement?.binding).toEqual(first.binding);
      expect(busyOutcome).toMatchObject({ status: 503 });
      let writes = 0;
      const outcome = await dispatch.poll(
        physical,
        op,
        undefined,
        () => {},
        async (_command, commit) =>
          commit(() => {
            writes += 1;
          })
      );
      expect(outcome).not.toBeNull();
      expect(writes, 'the acknowledged original must be delivered by the next poll').toBe(1);
      const { requestId, ...createFields } = createResult;
      const observed = inspect ? { state: 'absent', capacity: {} } : createFields;
      await dispatch.result(physical, op, { requestId, ...observed });
      expect(await pendingEffect).toEqual({ value: observed });
      expect(consumeResult).toHaveBeenCalledTimes(1);
      expect(consumeResult.mock.calls[0]?.[0]).toEqual(observed);
      return;
    }
    if (change === 'expired before first write') {
      const deliveryOwner = () => () => {
        if (!owner.verifyBeforePost()) throw new Error('Original attempt ended.');
      };
      const firstPending = dispatch.effect({ ...request, beforeDelivery: deliveryOwner }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const clock = vi
        .spyOn(Date, 'now')
        .mockReturnValue(Date.parse(placement!.createDeadline) + 1);
      let writes = 0;
      try {
        const delivered = await dispatch.poll(
          physical,
          'sandbox.create',
          undefined,
          () => {},
          async (_command, commit) =>
            commit(() => {
              writes += 1;
            })
        );
        expect(delivered).toBeNull();
      } finally {
        clock.mockRestore();
      }
      expect(writes, 'expired original Create must cause zero physical writes').toBe(0);
      expect(await firstPending).toHaveProperty('error');
      const retry = dispatch.effect({ ...request, beforeDelivery: deliveryOwner });
      void retry.catch(() => undefined);
      const redelivered = await dispatch.poll(
        physical,
        'sandbox.create',
        undefined,
        () => {},
        async (_command, commit) =>
          commit(() => {
            writes += 1;
          })
      );
      expect(redelivered).not.toBeNull();
      expect(writes, 'expiry must free the operation queue slot for one retry').toBe(1);
      return;
    }
    if (change === 'poller loses authority') {
      const consumeResult = vi.fn(async (..._args: unknown[]) => {});
      const inspect = {
        kind: 'storage.inspect' as const,
        requestId: '7'.repeat(64),
        input: { storageRef: placement!.storageRef, attachmentGeneration: 1 },
        beforeDelivery: () => () => {},
        consumeResult,
      };
      const pendingInspect = dispatch.effect(inspect).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      captured = Promise.withResolvers<object>();
      successorClient = connect(`http://127.0.0.1:${address.port}`);
      const successorProbe = successorClient.request({ ':path': '/' });
      successorProbe.resume();
      successorProbe.end();
      const successor = await captured.promise;
      let oldWrites = 0;
      let successorWrites = 0;
      const oldOutcome = await dispatch.poll(
        physical,
        'storage.inspect',
        undefined,
        () => {},
        async (_command, commit) => {
          // The poll was admitted on generation one. Lose carriage only inside the first-write callback.
          await transitionAdmittedNanoHostRuntimeTarget(nativeStorage, allocation);
          authority.admit({ physicalConnection: successor, identityId, connectionGeneration: 2 });
          authority.fencePredecessor(identityId, 1);
          await dispatch.readiness!(
            successor,
            Buffer.from(JSON.stringify({ physicalEpoch, ...provider })),
            target
          );
          return commit(() => {
            oldWrites += 1;
          });
        }
      );
      expect(oldOutcome).toBeNull();
      expect(oldWrites).toBe(0);
      const successorOutcome = await dispatch.poll(
        successor,
        'storage.inspect',
        undefined,
        () => {},
        async (_command, commit) =>
          commit(() => {
            successorWrites += 1;
          })
      );
      expect(successorOutcome).not.toBeNull();
      expect(successorWrites).toBe(1);
      const result = { state: 'absent', capacity: {} };
      await dispatch.result(successor, 'storage.inspect', {
        requestId: inspect.requestId,
        ...result,
      });
      expect(await pendingInspect).toEqual({ value: result });
      expect(consumeResult.mock.calls).toEqual([[result]]);
      return;
    }
    if (
      change.startsWith('review repeated') ||
      change === 'queued' ||
      change === 'native result' ||
      change === 'other result connection' ||
      change === 'stale result generation' ||
      change === 'aborted result producer' ||
      change === 'expired result producer' ||
      change === 'Create failure result' ||
      change === 'claim changes after enqueue'
    ) {
      const abort = new AbortController();
      pendingAbort = abort;
      let consumed: Readonly<Record<string, unknown>> | undefined;
      let consumedContext: unknown;
      let consumeCount = 0;
      let consumeArity = 0;
      const release = Promise.withResolvers<void>();
      const deadline = Date.now() + 10_000;
      const pending = dispatch
        .effect({
          ...request,
          signal: abort.signal,
          deliveryDeadlineUnixMs: deadline,
          consumeResult: async (...args) => {
            [consumed, consumedContext] = args;
            consumeArity = args.length;
            consumeCount += 1;
            if (change.startsWith('review repeated')) await release.promise;
          },
          beforeDelivery: () => () => {
            if (!owner.verifyBeforePost()) throw new Error('Original attempt ended.');
          },
        })
        .then(
          (value) => ({ value }),
          (error) => ({ error })
        );
      let claimChangedAfterEnqueue = false;
      for (
        let poll = 0;
        poll < 100 && received.length === 0 && !claimChangedAfterEnqueue;
        poll += 1
      ) {
        await dispatch.poll(
          physical,
          'sandbox.create',
          undefined,
          () => {},
          async (command, commit) => {
            expect(command.placement).toEqual(placement);
            expect(command.requestId).toBe(prepared.requestId);
            expect(Object.hasOwn(command, 'sandboxId')).toBe(false);
            expect(Object.hasOwn(command, 'input')).toBe(false);
            expect(Object.hasOwn(command, 'storageReservation')).toBe(false);
            if (change === 'claim changes after enqueue') {
              // This send callback is reached only after enqueue accepted the original null native ID.
              expect(placement!.providerNativeId).toBeNull();
              await nativeStorage.owner.writeStorageAttachment(
                {
                  kind: 'bind-placement-native-id',
                  original: placement!,
                  providerNativeId: 'native-id',
                },
                owner
              );
              expect(
                nativeStorage.owner.read((sqlite) =>
                  getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId })
                )
              ).toMatchObject({ state: 'ready', value: { providerNativeId: 'native-id' } });
              claimChangedAfterEnqueue = true;
              const outcome = await commit(() => {
                received.push(command);
              }).then(
                () => null,
                (error: unknown) => error
              );
              expect(received, 'the changed claim must cause zero physical writes').toHaveLength(0);
              expect(outcome).toBeNull();
              return;
            }
            expect(
              await commit(() => {
                received.push(command);
              })
            ).toBe(true);
          }
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (change === 'claim changes after enqueue') {
        expect(claimChangedAfterEnqueue).toBe(true);
        expect(await pending).toHaveProperty('error');
        expect(consumeCount).toBe(0);
        return;
      }
      expect(received).toHaveLength(1);
      if (change !== 'queued') {
        const result = createResult;
        if (change.startsWith('review repeated')) {
          if (change === 'review repeated late success') abort.abort();
          const observedReceipt =
            change === 'review repeated failure'
              ? { requestId: result.requestId, failureCode: 'effect_failed' }
              : result;
          const firstReceipt = dispatch.result(physical, 'sandbox.create', observedReceipt);
          void firstReceipt.catch(() => undefined);
          await vi.waitFor(() => expect(consumeCount).toBe(1));
          let repeatAcknowledged = false;
          const repeatReceipt = dispatch.result(physical, 'sandbox.create', observedReceipt).then(
            () => {
              repeatAcknowledged = true;
              return undefined;
            },
            (error: unknown) => error
          );
          await new Promise((resolve) => setImmediate(resolve));
          const callsBeforeAck = consumeCount;
          const earlyAck = repeatAcknowledged;
          release.resolve(undefined);
          const repeatError = await repeatReceipt;
          expect(callsBeforeAck, 'consumer calls before ACK, callback arity ' + consumeArity).toBe(
            1
          );
          expect(earlyAck, 'a repeat cannot ACK before its consumer').toBe(false);
          if (!repeatAcknowledged) expect(repeatError).toMatchObject({ status: 409 });
          await firstReceipt;
          expect(consumeArity).toBe(change === 'review repeated live success' ? 2 : 1);
          return;
        }
        if (change === 'Create failure result') {
          const failure = { failureCode: 'effect_failed' };
          await dispatch.result(physical, 'sandbox.create', {
            requestId: result.requestId,
            ...failure,
          });
          expect(await pending).toHaveProperty('error');
          expect(consumed).toEqual(failure);
          expect(consumeCount).toBe(1);
          expect(consumeArity).toBe(1);
          return;
        }
        if (change === 'aborted result producer' || change === 'expired result producer') {
          if (change === 'aborted result producer') {
            abort.abort();
            expect(await pending).toHaveProperty('error');
          }
          // Advance only the wall clock after acceptance; the connection and its durable readiness stay live.
          const clock =
            change === 'expired result producer'
              ? vi.spyOn(Date, 'now').mockReturnValue(deadline + 1)
              : undefined;
          try {
            expect(authority.mayCarryWork(physical)).toBe(true);
            await dispatch.result(physical, 'sandbox.create', result);
            const { requestId: _correlation, ...observed } = result;
            expect(
              consumedContext,
              `${change} must not receive Create promotion context`
            ).toBeUndefined();
            expect(consumeArity).toBe(1);
            expect(consumed).toEqual(observed);
            expect(consumeCount).toBe(1);
            if (change === 'expired result producer')
              expect(await pending).toEqual({ value: observed });
            await dispatch.result(physical, 'sandbox.create', result);
            expect(consumeCount).toBe(1);
          } finally {
            clock?.mockRestore();
          }
          return;
        }
        if (change === 'other result connection') {
          captured = Promise.withResolvers<object>();
          successorClient = connect(`http://127.0.0.1:${address.port}`);
          const successorProbe = successorClient.request({ ':path': '/' });
          successorProbe.resume();
          successorProbe.end();
          const successor = await captured.promise;
          expect(successor).not.toBe(physical);
          expect(
            await transitionAdmittedNanoHostRuntimeTarget(nativeStorage, allocation)
          ).toMatchObject({
            state: 'ready',
            value: { connectionGeneration: 2 },
          });
          authority.admit({ physicalConnection: successor, identityId, connectionGeneration: 2 });
          authority.fencePredecessor(identityId, 1);
          expect(authority.mayCarryWork(successor)).toBe(true);
          expect(authority.mayCarryWork(physical)).toBe(false);
          await dispatch.readiness!(
            successor,
            Buffer.from(JSON.stringify({ physicalEpoch, ...provider })),
            target
          );
          expect(authority.connectionGeneration(successor)).toBe(2);
          const outcome = await dispatch.result(successor, 'sandbox.create', result).then(
            () => null,
            (error: unknown) => error
          );
          expect(consumeCount, 'another admitted result connection must not consume Create').toBe(
            0
          );
          expect(outcome).toMatchObject({ status: 409 });
          return;
        }
        if (change === 'stale result generation') {
          // Separate the authenticated generation check from the unchanged durable target and connection object.
          const generation = vi.spyOn(authority, 'connectionGeneration').mockReturnValue(2);
          try {
            const outcome = await dispatch.result(physical, 'sandbox.create', result).then(
              () => null,
              (error: unknown) => error
            );
            expect(consumeCount, 'a stale result generation must not consume Create').toBe(0);
            expect(outcome).toMatchObject({ status: 409 });
          } finally {
            generation.mockRestore();
          }
        }
        const { providerNativeId: _missing, ...withoutNative } = result;
        await expect(
          dispatch.result(physical, 'sandbox.create', withoutNative)
        ).rejects.toMatchObject({ status: 409 });
        await expect(
          dispatch.result(physical, 'sandbox.create', {
            ...result,
            sandboxId: 'nh-aaaaaaaaaaaaaaaa',
          })
        ).rejects.toMatchObject({ status: 409 });
        await expect(
          dispatch.result(physical, 'sandbox.create', { ...result, providerNativeId: '' })
        ).rejects.toMatchObject({ status: 409 });
        expect(consumed).toBeUndefined();
        await dispatch.result(physical, 'sandbox.create', result);
        const { requestId: _correlation, ...observed } = result;
        expect(await pending).toEqual({ value: observed });
        expect(consumed?.providerNativeId).toBe('native-id');
        expect(consumedContext, 'matched Create must forward the authenticated generation').toEqual(
          {
            connectionGeneration: authority.connectionGeneration(physical),
          }
        );
        expect(consumeCount).toBe(1);
        await dispatch.result(physical, 'sandbox.create', result);
        expect(consumeCount, 'completed result read-back must not consume again').toBe(1);
        await expect(
          dispatch.result(physical, 'sandbox.create', {
            ...result,
            providerNativeId: 'different-native',
          })
        ).rejects.toMatchObject({ status: 409 });
        expect(consumeCount).toBe(1);
        return;
      }
      // No invented native success: a lost post-write result stays held and cannot authorize another send.
      abort.abort();
      expect(await pending).toHaveProperty('error');
      const historical = await nativeStorage.owner.writeStorageReservation(command, owner);
      expect(historical.firstCommit).toBe(false);
      expect(historical.binding).toEqual(first.binding);
      await expect(
        dispatch.effect(physical, { ...request, storageReservation: historical })
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        dispatch.effect(physical, { ...request, storageReservation: first })
      ).rejects.toMatchObject({
        operation: 'sandbox.create',
        requestId: prepared.requestId,
      });
      let oneArgSettled = false;
      let oneArgRejection: unknown;
      void dispatch.effect({ ...request, storageReservation: first }).then(
        () => {
          oneArgSettled = true;
        },
        (error: unknown) => {
          oneArgSettled = true;
          oneArgRejection = error;
        }
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      const oneArgError = oneArgRejection as
        | { operation?: unknown; requestId?: unknown }
        | undefined;
      const oneArgState = !oneArgSettled
        ? 'pending'
        : oneArgError?.operation === 'sandbox.create' &&
            oneArgError.requestId === prepared.requestId
          ? 'excluded'
          : 'unexpected';
      expect(oneArgState, 'one-arg Create exclusion must be visible on the next tick').toBe(
        'excluded'
      );
      expect(await dispatch.poll(physical, 'sandbox.create')).toBeNull();
      expect(received).toHaveLength(1);
    } else if (change === 'first') {
      const consumeResult = vi.fn(async (..._args: unknown[]) => {});
      await expect(dispatch.effect(physical, { ...request, consumeResult })).resolves.toEqual({
        state: 'created',
      });
      expect(consumeResult).not.toHaveBeenCalled();
      expect(received).toHaveLength(1);
    } else {
      await expect(dispatch.effect(physical, request)).rejects.toMatchObject({
        status: change === 'missing placement' ? 400 : 409,
      });
      expect(received).toHaveLength(0);
    }
  } finally {
    const gate = new Int32Array(placementCommit.gate);
    Atomics.store(gate, 2, 1);
    Atomics.notify(gate, 2);
    placementCommit.enabled = false;
    restoreCensus?.();
    pendingAbort?.abort();
    successorClient?.destroy();
    client?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await shutdownTestStoreWorker(coreDb);
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});
