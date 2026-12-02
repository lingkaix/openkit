// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyScopedMigrations } from '../storage/migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  clonePlacementRecordHistory,
  readPlacementHistoryRuntimeIdForOperation,
  readPlacementLifecycleColumn,
  recordPlacementIdleDelete,
  snapshotPlacementJournalRows,
  writePlacementRecordSchemaVersion,
} from '../storage/test-support/nanohost-placement-witness.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { settleCoreIdleJournal } from './core-journal-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import { markSchedulerExecutionAttemptClosing } from './execution-attempts.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  settleExecutionJournalStep,
  writeExecutionJournalIntent,
} from './execution-journal.js';
import { readConsumedIdleDelete } from './execution-reconciler.js';
import type { ExecutionJournalIntent } from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import { nanoHostSandboxId } from './nanohost-capture-anchors.js';
import {
  createNanoHostEffectRequest,
  stableNanoHostEffectJson,
} from './nanohost-effect-identity.js';
import {
  createNanoHostSessionDispatch,
  NanoHostEffectNotEnqueuedError,
  registerNanoHostSessionEffectRoutes,
} from './nanohost-session-dispatch.js';
import {
  getWorkerBackendSession,
  recordWorkerBackendSessionMaterializing,
} from './worker-backend-sessions.js';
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

/** Actual FULL acknowledgements gate the receiver on the original placement. */
it.each([
  'first',
  'queued',
  'expired before first write',
  'original closes before first write',
  'first write wins before original closure',
  'poller loses authority',
  'native busy before first write',
  'review busy status',
  'probe route JSON',
  'probe route raw',
  'probe route JSON exposure',
  'probe route JSON repeated exposure denial',
  'probe route JSON missing owner proof',
  'probe route raw exposure',
  'probe route raw initial source',
  'probe route JSON unrelated history',
  'probe exact placement decode unavailable',
  'probe route raw unrelated history',
  'probe reentrant direct entry',
  'probe reentrant queued entry',

  'probe settling same connection poll',
  'probe same Epoch completion on successor',
  'r2d cold consumer retry across poll',
  'r2d failed receipt retry across poll',
  'review r2e carriage read outage across poll',
  'review r2f pending receipt copy',
  'r2d undecodable original across poll',
  'r2d joined receipt across poll',
  'r2d joined receipt changed scope',
  'r2d repeat completed failure on successor',
  'probe completed then same',
  'probe completed while a different Create is pending',
  'probe completed then failure',
  'probe failed then success',
  'probe native ID bound length',
  'probe cold scoped history',
  'probe cold placement decode unavailable',
  'probe Epoch replaces settling Create',
  'review busy beforeDelivery',
  'review busy assertOwner',
  'native result',
  'other result connection',
  'stale result generation',
  'aborted result producer',
  'expired result producer',
  'probe live Epoch replacement',
  'r2d producer after completed success',
  'r2d producer after completed failure',
  'r2d direct after completed failure',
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
  'review r2e queued input copy',
  'review r2e queued reservation copy',
  'review r2f external JSON placement',
  'review r2f external JSON reservation',
  'review r2f unchanged JSON placement',
  'review r2f unchanged JSON reservation',
  'review r2l Node JSON placement copy',
  'review r2l Node JSON reservation copy',
  'review r2g raw local body',
  'review r2g raw foreign body',
  'review r2g raw local source',
  'review r2g raw foreign source',
  'review r2g raw direct foreign',
  'review r2l raw Node body',
  'review r2l raw direct Node',
  'review r2i cleanup bridge.close method',
  'review r2i cleanup sandbox.delete method',
  'review r2i cleanup bridge.close closure',
  'review r2i cleanup sandbox.delete closure',
  'review r2k result-only cold receiver',
  'review r2k result-only adopted receiver',
  'review r2k result-only poll-first receiver',
  'review r2l owner bridge.close distinct',
  'review r2l owner bridge.close same',
  'review r2l owner bridge.close separate callable',
  'review r2l owner sandbox.delete distinct',
  'review r2l owner sandbox.delete same',
  'review r2l owner sandbox.delete separate callable',
  'review r2l data null prototype',
  'review r2l data plain record',
  'review r2l data Node record',
  'review r2l data array',
  'review r2l data Node array',
  'review r2l data Uint8Array',
  'review r2l data Node Uint8Array',
  'review r2l data Buffer',
  'review r2l data VM record',
  'review r2l data dictionary child',
  'review r2l data class instance',
  'review r2l data record accessor',
  'review r2l data array constructor accessor',
  'review r2l data array subclass',
  'review r2l data bytes with Proxy prototype',
  'review r2l expectation list constructor accessor',
  'review r2m direct requestId',
  'review r2m direct input',
  'review r2m direct kind',
  'review r2m queued requestId',
  'review r2m queued input',
  'review r2m queued deliveryDeadlineUnixMs',
  'review r2m queued storageReservation',
  'review r2m queued imageSettlement',
  'review r2m queued imageExecution',
  'review r2m queued imageExecution.actor',
  'review r2m queued imageExecution.workId',
  'review r2m queued cleanupCarriage',
  'review r2m queued cleanupCarriage.target',
  'review r2m result-only kind',
  'review r2m result-only requestId',
  'review r2m result-only originPhysicalEpoch',
  'review r2m result-only cleanupTarget',
  'review r2m result-only imageSettlement',
  'review r2m inherited requestId',
  'review r2m sparse array',
  'review r2f direct import bytes array',
  'review r2f direct import bytes buffer',
  'claim changes after enqueue',
  'cleaned original Delete redelivery',
  'cleaned reused resident Delete redelivery',
  'consumed historical Delete redelivery',
  'historical Delete redelivery without a resident',
  'late historical Delete redelivery',
] as const)('C1 native reservation to exact physical receiver: %s', async (change) => {
  const root = mkdtempSync(join(tmpdir(), 'c1-reservation-carriage-'));
  const coreDb = createTestCoreDb(root);
  placementCommit.enabled =
    change === 'native busy before first write' ||
    change.startsWith('review busy') ||
    change.startsWith('probe route');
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
    ...(change.startsWith('review r2m queued')
      ? {
          settlePreparedImage: async () => {
            throw new Error('Fixture does not submit an image result.');
          },
        }
      : {}),
    effectHandler: async (request) => {
      if (change.startsWith('review r2f direct import bytes')) {
        await Promise.resolve();
        return (request.input.body as Uint8Array)[0];
      }
      received.push(request);
      return { state: 'created' };
    },
  });
  let captured = Promise.withResolvers<object>();
  const app = new Hono<{ Variables: AuthVariables }>();
  let exposureFails = false;
  let exposureDenied = false;
  registerNanoHostSessionEffectRoutes({
    app,
    dispatch,
    exposureAvailable: () => {
      if (exposureFails) throw new Error('Temporary read unavailable');
      return !exposureDenied;
    },
  });
  const listener = getRequestListener(app.fetch);
  const server = createServer((request, response) => {
    if (request.url === '/') {
      captured.resolve(readNanoHostPhysicalConnectionContext(request)!);
      response.end();
    } else {
      void listener(request, response);
    }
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
    const workspace = createTestWorkspaceDb(root, workspaceId);
    applyScopedMigrations(workspace);
    closeTestCoreDb(workspace);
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
      const readActual = nativeStorage.owner.read.bind(nativeStorage.owner);
      // Duplicate the committed row at the census query boundary.
      const observation = vi.spyOn(nativeStorage.owner, 'read').mockImplementation((read) =>
        readActual((sqlite) => {
          const prepare = sqlite.prepare.bind(sqlite);
          const census = vi.spyOn(sqlite, 'prepare').mockImplementation((sql) => {
            const statement = prepare(sql);
            if (sql.includes('WHERE provider_gateway_ref = ? AND provider_workspace = ?')) {
              const all = statement.all.bind(statement);
              vi.spyOn(statement, 'all').mockImplementation((...params) => {
                const rows = all(...params);
                expect(rows).toHaveLength(1);
                return [rows[0], rows[0]];
              });
            }
            return statement;
          });
          try {
            return read(sqlite);
          } finally {
            census.mockRestore();
          }
        })
      );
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
    if (
      change === 'cleaned original Delete redelivery' ||
      change === 'cleaned reused resident Delete redelivery' ||
      change === 'consumed historical Delete redelivery' ||
      change === 'historical Delete redelivery without a resident' ||
      change === 'late historical Delete redelivery'
    ) {
      await nativeStorage.owner.writeStorageAttachment(
        { kind: 'bind-placement-native-id', original: placement!, providerNativeId: 'native-id' },
        owner
      );
      const historical = change === 'historical Delete redelivery without a resident';
      const reused = change === 'cleaned reused resident Delete redelivery';
      const laterAttempt = reused || historical;
      const sandboxBindingRef = historical
        ? 'historical-sandbox-binding'
        : command.placement.projection.sandboxBindingRef;
      if (laterAttempt) {
        // The fixture seeds the resident; the first Turn delivered no Worker command.
        closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
          attemptId: attempt.attemptId,
          cause: 'fixture-first-turn-closed',
          noOutstandingEffects: true,
        });
      }
      const deleteEntry = laterAttempt
        ? await createTestQueueEntry(coreDb, {
            workspaceId,
            threadId: entry.threadId,
            backendId: 'nanohost',
            queueEntryId: 'queue-c1-reused',
            requestedAgentId: 'agent_worker',
            text: 'Admit the next Turn in the original AgentSession.',
            triggerActor: entry.triggerActor,
            turnId: testEntityId('tu', 'c1-reused-turn'),
          })
        : entry;
      const { attemptId } = laterAttempt
        ? createSchedulerExecutionAttempt(coreDb, {
            entry: deleteEntry,
            preparationInput: { admission: deleteEntry },
          })
        : attempt;
      const attemptBindingRef = reused ? 'later-Turn-binding' : sandboxBindingRef;
      const logicalId = reused
        ? nanoHostSandboxId(command.placement.projection.sandboxCompatibilityKey)
        : 'nh-0123456789abcdef';
      const identity = {
        agentSessionId: historical ? testEntityId('as', 'historical-delete') : facts.agentSessionId,
        backendKind: 'openshell' as const,
        backendSessionId: `${logicalId}-0123456789abcdef`,
        deploymentId,
        packageSnapshotId: laterAttempt ? 'later-package' : 'original-package',
        runtimeTargetId: targetId,
        stagingDirectoryRef: 'runtime-staging/original-package',
        transientProviderInstanceId: null,
      };
      bindSchedulerExecutionAttemptSession(coreDb, {
        attemptId,
        agentSessionId: identity.agentSessionId,
      });
      finalizeSchedulerExecutionAttemptInput(coreDb, {
        attemptId,
        inputRef: identity.packageSnapshotId,
        bindingRef: attemptBindingRef,
      });
      await recordWorkerBackendSessionMaterializing(coreDb, {
        identity,
        lineage: deleteEntry,
        backendLineage: { kind: 'reference', imageRef: 'worker:test' },
        backendVersion: '0.0.99',
        sandboxBindingRef: attemptBindingRef,
      });
      for (const [fromState, toState] of [
        ['materializing', 'cleanup-pending'],
        ['cleanup-pending', 'physical-cleaned'],
      ] as const) {
        await nativeStorage.owner.backendSession({
          kind: 'transition',
          attemptId,
          fromState,
          toState,
        });
      }
      const { requestId } = createNanoHostEffectRequest(identity, attemptId, 'sandbox.delete', {
        sandboxId: logicalId,
      });
      expect(placement!.providerAddress).not.toBe(logicalId);
      const result = { requestId, sandboxId: placement!.providerAddress, state: 'deleted' };
      await expect(
        dispatch.result(physical, 'sandbox.delete', { ...result, sandboxId: logicalId })
      ).rejects.toThrow('does not match a pending request');
      await expect(
        dispatch.result(physical, 'sandbox.delete', { ...result, state: 'unknown' })
      ).rejects.toThrow('does not match a pending request');
      const redelivery = client.request({
        ':method': 'POST',
        ':path': '/api/nanohost/transport/effects/sandbox.delete/result',
        'content-type': 'application/json',
      });
      const response = once(redelivery, 'response');
      redelivery.end(JSON.stringify(result));
      const [headers] = await response;
      expect(headers[':status']).toBe(historical ? 409 : 204);
      const body: Buffer[] = [];
      for await (const chunk of redelivery) body.push(Buffer.from(chunk));
      if (!historical) expect(Buffer.concat(body)).toHaveLength(0);
      const committedId = requestId!;
      const consumed =
        change === 'cleaned original Delete redelivery' || reused
          ? result
          : { ...result, sandboxId: logicalId };
      const fingerprint = commandInputHash({
        sandboxId: consumed.sandboxId,
        state: consumed.state,
      });
      const span = {
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        name: 'sandbox.delete',
        kind: 'INTERNAL' as const,
        flags: 0,
        startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
        endTimeUnixNano: null,
        status: { code: 'UNSET' as const },
        attributes: [],
        droppedAttributesCount: 0,
        events: [],
        droppedEventsCount: 0,
        links: [],
        droppedLinksCount: 0,
        instrumentationScope: { name: 'openkit.test', attributes: [], droppedAttributesCount: 0 },
        resource: { attributes: [], droppedAttributesCount: 0 },
      };
      const intent: ExecutionJournalIntent = {
        execution: {
          ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${committedId}` },
          definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
          workId: committedId,
          fingerprint,
          exclusionRefs: [sandboxBindingRef, physicalEpoch],
          span,
        },
        stepId: `effect:${committedId}`,
        parentStepId: null,
        parent: null,
        inspectedStep: null,
        carriage: {
          operation: 'sandbox.delete',
          requestId: committedId,
          sequence: null,
          bindingRef: sandboxBindingRef,
        },
        control: {
          definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
          kind: 'release',
          target: { backendKind: 'openshell', targetId, allocationRef: sandboxBindingRef },
          workId: committedId,
          operationId: committedId,
          attemptId,
          invocationId: committedId,
          actor: entry.triggerActor,
          inputRefs: [identity.packageSnapshotId],
          outputRefs: [],
          fingerprint,
          permittingDecisionRef: null,
          authorityRefs: reused ? [attemptBindingRef, sandboxBindingRef] : [sandboxBindingRef],
          retryDeclarationRef: null,
          retryPermitted: false,
          deadlineUnixNano: null,
          physicalFenceRefs: [physicalEpoch],
        },
        span: { ...span, spanId: 'c'.repeat(16), parentSpanId: span.spanId },
      };
      if (change === 'late historical Delete redelivery') {
        const witness = executionJournalProcessWitness();
        const ref = { execution: intent.execution.ref, stepId: intent.stepId };
        const decoy: ExecutionJournalIntent = {
          ...intent,
          stepId: `${intent.stepId}:other`,
          inspectedStep: ref,
          control: {
            ...intent.control,
            kind: 'consume-receipt',
            target: null,
            invocationId: `${intent.control.invocationId}:other`,
            inputRefs: [commandInputHash({ wrong: true })],
          },
          span: {
            ...intent.span,
            name: 'unrelated-consume-witness',
            spanId: 'd'.repeat(16),
            links: [
              {
                traceId: intent.span.traceId,
                spanId: intent.span.spanId,
                flags: intent.span.flags,
                attributes: [],
                droppedAttributesCount: 0,
              },
            ],
          },
        };
        coreDb.sqlite.transaction(() => {
          writeExecutionJournalIntent(coreDb, intent, witness);
          settleCoreIdleJournal(coreDb, intent, 'unknown', undefined, witness);
          writeExecutionJournalIntent(coreDb, decoy, witness);
          const root = readExecutionJournalRoot(coreDb, ref.execution);
          settleExecutionJournalStep(coreDb, {
            ref: { execution: ref.execution, stepId: decoy.stepId },
            expectedExecutionRevision: root.revision,
            state: 'completed',
            outputRefs: [fingerprint],
            span: {
              ...decoy.span,
              endTimeUnixNano: decoy.span.startTimeUnixNano,
              status: { code: 'OK' },
            },
            nextPhase: 'closing',
            terminalCause: root.terminalCause,
            exclusionRefs: root.exclusionRefs,
          });
        })();
        await expect(dispatch.result(physical, 'sandbox.delete', consumed)).rejects.toThrow(
          'NanoHost idle cleanup retained consumption conflicts.'
        );
        coreDb.sqlite.transaction(() =>
          settleCoreIdleJournal(coreDb, intent, 'completed', fingerprint, witness)
        )();
        await expect(
          dispatch.result(physical, 'sandbox.delete', consumed)
        ).resolves.toBeUndefined();
        expect(readExecutionJournalInvocation(coreDb, ref)).toMatchObject({
          state: 'unknown',
          control: { outputRefs: [] },
        });
        return;
      }
      recordPlacementIdleDelete(coreDb, intent, fingerprint);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) => {
          const cleaned = getWorkerBackendSession({ sqlite }, attemptId)!;
          return readConsumedIdleDelete(coreDb, cleaned, { sqlite });
        })
      ).toMatchObject({ kind: 'idle-deleted', requestId });
      await expect(dispatch.result(physical, 'sandbox.delete', consumed)).resolves.toBeUndefined();
      return;
    }
    if (change.startsWith('review r2i cleanup')) {
      const runtime = nativeStorage.owner.readRuntimeTarget(targetId);
      if (runtime.state !== 'ready' || !runtime.value)
        throw new Error('Fixture RuntimeTarget is unavailable.');
      const operation = change.includes('bridge.close') ? 'bridge.close' : 'sandbox.delete';
      if (operation === 'sandbox.delete') {
        await nativeStorage.owner.writeStorageAttachment(
          { kind: 'bind-placement-native-id', original: placement!, providerNativeId: 'native-id' },
          owner
        );
      }
      const registered = nativeStorage.owner.read((db) =>
        getWorkerStoragePlacement({ sqlite: db }, { createAttemptId: attempt.attemptId })
      );
      if (registered.state !== 'ready' || !registered.value)
        throw new Error('Fixture placement is unavailable.');
      const carriage = {
        target: { ...runtime.value },
        checks: 0,
        admissions: [] as { kind: typeof operation; requestId: string }[],
        assertCurrent() {
          this.checks++;
        },
        admit(command: { kind: typeof operation; requestId: string }) {
          this.admissions = [...this.admissions, command];
        },
      };
      if (change.endsWith('closure')) {
        carriage.assertCurrent = () => {
          carriage.checks++;
        };
        carriage.admit = (command) => {
          carriage.admissions.push(command);
        };
      }
      const abort = new AbortController();
      const requestId = prepared.requestId!;
      const outcome = dispatch
        .effect({
          kind: operation,
          requestId,
          input: { placement: registered.value, sandboxId: registered.value.providerAddress },
          cleanupCarriage: carriage,
          signal: abort.signal,
          beforeDelivery: () => () => {},
        })
        .then(
          () => 'resolved',
          () => 'rejected'
        );
      try {
        carriage.target.targetId = 'replacement-target';
        const command = await dispatch.poll(physical, operation);
        const state = await Promise.race([
          outcome,
          new Promise<string>((resolve) => setImmediate(() => resolve('pending'))),
        ]);
        expect({
          commandId: command?.requestId,
          checks: carriage.checks,
          admissions: carriage.admissions,
          state,
        }).toEqual({
          commandId: requestId,
          checks: 1,
          admissions: [{ kind: operation, requestId }],
          state: 'pending',
        });
      } finally {
        abort.abort();
      }
      return;
    }
    const createResult = {
      requestId: prepared.requestId!,
      sandboxId: placement!.providerAddress,
      state: placement!.providerAddress,
      providerNativeId: 'native-id',
      storage,
    };
    if (change === 'review r2m sparse array') {
      const sparse = new Array(0xffffffff);
      sparse[0] = 41;
      const effect = {
        kind: 'image.acquire',
        requestId: createResult.requestId,
        input: { imageReference: sparse },
      };
      const start = performance.now();
      await expect(dispatch.effect(physical, effect)).rejects.toMatchObject({ status: 400 });
      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(5_000);
      console.info(`Sparse array refusal completed in ${elapsedMs.toFixed(2)} ms.`);
      expect(received).toHaveLength(0);
      await expect(
        dispatch.effect(physical, { ...effect, input: { imageReference: [41] } })
      ).resolves.toEqual({ state: 'created' });
      expect(received).toHaveLength(1);
      return;
    }
    if (change === 'review r2m inherited requestId') {
      const inherited = vi.fn(() => 'f'.repeat(64));
      const prototype = Object.defineProperty({}, 'requestId', { get: inherited });
      const effect = Object.assign(Object.create(prototype), {
        kind: 'image.acquire',
        input: { imageReference: 'example:own-field', requestId: createResult.requestId },
      });
      await expect(dispatch.effect(physical, effect)).resolves.toEqual({ state: 'created' });
      expect(inherited).not.toHaveBeenCalled();
      expect(received).toHaveLength(1);
      expect(received[0]).not.toHaveProperty('requestId');
      return;
    }
    if (change.startsWith('review r2m')) {
      const [, , entry, path] = change.split(' ');
      const runtime = nativeStorage.owner.readRuntimeTarget(targetId);
      if (runtime.state !== 'ready' || !runtime.value)
        throw new Error('Fixture target is unavailable.');
      const abort = new AbortController();
      const requestId = createResult.requestId;
      const target = runtime.value;
      const journal = () => snapshotPlacementJournalRows(coreDb);
      const before = journal();
      const digest = `sha256:${'a'.repeat(64)}`;
      const storageCase = path === 'storageReservation';
      const cleanupCase = path!.startsWith('cleanupCarriage');
      const operation = storageCase
        ? 'sandbox.create'
        : cleanupCase
          ? 'bridge.close'
          : 'image.acquire';
      const image = {
        imageSettlement: {
          authoredArtifactId: testEntityId('ar', 'r2m-field'),
          authoredArtifactVersion: 1 as const,
          authoredContentDigest: digest,
          inputDigest: digest,
        },
        imageExecution: {
          actor: { kind: 'user' as const, id: userId },
          workId: 'r2m-field',
          authorize: () => ({ kind: 'valid' as const, value: undefined }),
        },
      };
      const effect = {
        ...(storageCase ? request : {}),
        kind: operation,
        requestId,
        input: storageCase
          ? request.input
          : cleanupCase
            ? { sandboxId: createResult.sandboxId, placement }
            : { imageReference: 'example:own-field' },
        deliveryDeadlineUnixMs: Date.now() + 60_000,
        signal: abort.signal,
        ...(cleanupCase ? { cleanupCarriage: { target, assertCurrent() {}, admit() {} } } : {}),
        ...(operation === 'image.acquire' && entry === 'queued' ? image : {}),
      };
      class CleanupExpectation {
        readonly kind = 'bridge.close' as const;
        readonly requestId = requestId;
        readonly originPhysicalEpoch = physicalEpoch;
        readonly cleanupTarget = target;
        readonly imageSettlement = undefined;
        #results: unknown[] = [];

        get results() {
          return this.#results;
        }

        async consumeResult(result: Readonly<Record<string, unknown>>) {
          this.#results.push(result);
        }
      }
      const expectation = new CleanupExpectation();
      const field = path!.split('.').at(-1)!;
      const carrier =
        path === 'cleanupCarriage.target'
          ? effect.cleanupCarriage!
          : path!.startsWith('imageExecution.')
            ? effect.imageExecution!
            : entry === 'result-only'
              ? expectation
              : effect;
      const descriptor = Object.getOwnPropertyDescriptor(carrier, field)!;
      expect(descriptor).toHaveProperty('value');
      const getter = vi.fn(() => descriptor.value);
      Object.defineProperty(carrier, field, { configurable: true, get: getter });
      const submit = () =>
        entry === 'result-only'
          ? dispatch.expectResultOnly!([expectation])
          : entry === 'direct'
            ? dispatch.effect(physical, effect)
            : dispatch.effect(effect);
      const result = { sandboxId: createResult.sandboxId, state: 'deleted' };
      try {
        await expect(
          Promise.race([
            Promise.resolve().then(submit),
            new Promise<string>((resolve) => setImmediate(() => resolve('pending'))),
          ])
        ).rejects.toMatchObject({ status: 400 });
        expect(getter).not.toHaveBeenCalled();
        expect(received).toHaveLength(0);
        expect(await dispatch.poll(physical, operation)).toBeNull();
        await expect(
          dispatch.result(physical, 'bridge.close', { requestId, ...result })
        ).rejects.toThrow('does not match a pending request');
        expect(expectation.results).toEqual([]);
        expect(journal()).toEqual(before);

        Object.defineProperty(carrier, field, descriptor);
        const control = submit();
        void control.catch(() => undefined);
        if (entry === 'result-only') {
          await dispatch.result(physical, 'bridge.close', { requestId, ...result });
          await expect(control).resolves.toEqual({ kind: 'bridge.close', result });
          expect(expectation.results).toEqual([result]);
        } else if (entry === 'queued') {
          await vi.waitFor(async () =>
            expect(await dispatch.poll(physical, operation)).toMatchObject({ requestId })
          );
        } else {
          await expect(control).resolves.toEqual({ state: 'created' });
          expect(received).toHaveLength(1);
        }
      } finally {
        abort.abort();
      }
      return;
    }
    if (change.startsWith('review r2l owner')) {
      const operation = change.includes('bridge.close') ? 'bridge.close' : 'sandbox.delete';
      if (operation === 'sandbox.delete') {
        await nativeStorage.owner.writeStorageAttachment(
          { kind: 'bind-placement-native-id', original: placement!, providerNativeId: 'native-id' },
          owner
        );
      }
      const runtime = nativeStorage.owner.readRuntimeTarget(targetId);
      const registered = nativeStorage.owner.read((sqlite) =>
        getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId })
      );
      if (
        runtime.state !== 'ready' ||
        !runtime.value ||
        registered.state !== 'ready' ||
        !registered.value
      )
        throw new Error('Fixture cleanup target is unavailable.');
      const row = registered.value;
      const abort = new AbortController();
      class CleanupOwner {
        readonly kind = operation;
        readonly requestId = createResult.requestId;
        readonly originPhysicalEpoch = physicalEpoch;
        readonly input = { sandboxId: row.providerAddress, placement: row };
        readonly cleanupTarget = runtime.value!;
        readonly cleanupCarriage = { target: this.cleanupTarget, assertCurrent() {}, admit() {} };
        readonly signal = abort.signal;
        #calls = 0;

        get calls() {
          return this.#calls;
        }

        async consumeResult() {
          this.#calls++;
        }
      }
      const producer = new CleanupOwner();
      const adopter = change.endsWith('distinct') ? new CleanupOwner() : producer;
      const live = dispatch.effect(producer);
      void live.catch(() => undefined);
      expect(await dispatch.poll(physical, operation)).toMatchObject({
        requestId: producer.requestId,
      });
      abort.abort();
      const replacement = vi.fn(async function (this: CleanupOwner) {
        expect(this).toBe(adopter);
      });
      if (change.endsWith('separate callable')) adopter.consumeResult = replacement;
      const settled = dispatch.expectResultOnly!([adopter]);
      void settled.catch(() => undefined);
      const result = { sandboxId: row.providerAddress, state: 'deleted' };
      await dispatch.result(physical, operation, { requestId: producer.requestId, ...result });
      await expect(settled).resolves.toEqual({ kind: operation, result });
      expect(producer.calls).toBe(1);
      expect(adopter.calls).toBe(1);
      expect(replacement).toHaveBeenCalledTimes(Number(change.endsWith('separate callable')));
      return;
    }
    if (
      change.startsWith('review r2l data') ||
      change === 'review r2l expectation list constructor accessor'
    ) {
      const runtime = nativeStorage.owner.readRuntimeTarget(targetId);
      if (runtime.state !== 'ready' || !runtime.value)
        throw new Error('Fixture RuntimeTarget is unavailable.');
      const readAccessor = vi.fn(() => Array);
      const enterPrototype = vi.fn((target: object) => Object.getPrototypeOf(target));
      class RecordCandidate {
        readonly data = 41;
      }
      class ArrayCandidate extends Array<number> {}
      const plain = { data: 41 };
      const controls = new Map<string, unknown>([
        ['null prototype', Object.assign(Object.create(null), plain)],
        ['plain record', plain],
        ['Node record', deserialize(serialize(plain))],
        ['array', [41]],
        ['Node array', deserialize(serialize([41]))],
        ['Uint8Array', Uint8Array.of(41)],
        ['Node Uint8Array', deserialize(serialize(Uint8Array.of(41)))],
        ['Buffer', Buffer.from([41])],
      ]);
      const refused = new Map<string, unknown>([
        ['VM record', runInNewContext('({ data: 41 })')],
        ['dictionary child', Object.assign(Object.create(Object.create(null)), plain)],
        ['class instance', new RecordCandidate()],
        [
          'record accessor',
          Object.defineProperty({}, 'data', { enumerable: true, get: readAccessor }),
        ],
        [
          'array constructor accessor',
          Object.defineProperty([41], 'constructor', { get: readAccessor }),
        ],
        ['array subclass', ArrayCandidate.of(41)],
        [
          'bytes with Proxy prototype',
          Object.setPrototypeOf(
            Uint8Array.of(41),
            new Proxy(Uint8Array.prototype, { getPrototypeOf: enterPrototype })
          ),
        ],
      ]);
      const name = change.replace('review r2l data ', '');
      const listTest = change === 'review r2l expectation list constructor accessor';
      const accepted = controls.has(name);
      const value = accepted ? controls.get(name) : refused.get(name);
      const consumeResult = vi.fn(async () => {});
      const expectation = {
        kind: 'bridge.close' as const,
        requestId: createResult.requestId,
        originPhysicalEpoch: physicalEpoch,
        cleanupTarget: { ...runtime.value, data: value },
        consumeResult,
      };
      const result = { sandboxId: createResult.sandboxId, state: 'deleted' };
      if (listTest) {
        const list = Object.defineProperty([expectation], 'constructor', { get: readAccessor });
        expect(() => dispatch.expectResultOnly!(list)).toThrow(
          expect.objectContaining({ status: 400 })
        );
        expect(readAccessor).not.toHaveBeenCalled();
        await expect(
          dispatch.result(physical, 'bridge.close', { requestId: expectation.requestId, ...result })
        ).rejects.toThrow('does not match a pending request');
        return;
      }
      expect(accepted || refused.has(name)).toBe(true);
      const abort = new AbortController();
      const effect = {
        kind: 'image.acquire' as const,
        requestId: createResult.requestId,
        input: { imageReference: value },
        signal: abort.signal,
      };
      try {
        if (accepted) {
          await expect(dispatch.effect(physical, effect)).resolves.toEqual({ state: 'created' });
          expect(received).toEqual([expect.objectContaining({ input: { imageReference: value } })]);
          const queued = dispatch.effect(effect);
          void queued.catch(() => undefined);
          expect(await dispatch.poll(physical, 'image.acquire')).toMatchObject({
            imageReference: value,
          });
          const retained = dispatch.expectResultOnly!([expectation]);
          await dispatch.result(physical, 'bridge.close', {
            requestId: expectation.requestId,
            ...result,
          });
          await expect(retained).resolves.toEqual({ kind: 'bridge.close', result });
          expect(consumeResult).toHaveBeenCalledExactlyOnceWith(result);
        } else {
          const journal = () => snapshotPlacementJournalRows(coreDb);
          const before = journal();
          const direct = dispatch.effect(physical, effect);
          const queued = dispatch.effect(effect);
          void direct.catch(() => undefined);
          void queued.catch(() => undefined);
          const retained = Promise.resolve().then(() => dispatch.expectResultOnly!([expectation]));
          void retained.catch(() => undefined);
          const status = (entry: Promise<unknown>) =>
            Promise.race([
              entry.then(
                () => 'accepted',
                (error) => error.status
              ),
              new Promise<string>((resolve) => setImmediate(() => resolve('pending'))),
            ]);
          const statuses = await Promise.all([status(direct), status(queued), status(retained)]);
          expect(readAccessor).not.toHaveBeenCalled();
          expect(enterPrototype).not.toHaveBeenCalled();
          expect(statuses).toEqual([400, 400, 400]);
          expect(received).toHaveLength(0);
          expect(await dispatch.poll(physical, 'image.acquire')).toBeNull();
          await expect(
            dispatch.result(physical, 'bridge.close', {
              requestId: expectation.requestId,
              ...result,
            })
          ).rejects.toThrow('does not match a pending request');
          expect(consumeResult).not.toHaveBeenCalled();
          expect(journal()).toEqual(before);
        }
      } finally {
        abort.abort();
      }
      return;
    }
    if (change.startsWith('review r2k result-only')) {
      const requestId = createResult.requestId;
      if (change.endsWith('cold receiver')) {
        class CreateExpectation {
          readonly kind = 'sandbox.create' as const;
          readonly requestId = requestId;
          readonly originPhysicalEpoch = physicalEpoch;
          #receipts: unknown[] = [];

          get receipts() {
            return this.#receipts;
          }

          async consumeResult(result: Readonly<Record<string, unknown>>) {
            this.#receipts.push(result);
          }
        }
        const owner = new CreateExpectation();
        const settlement = dispatch.expectResultOnly!([owner]);
        void settlement.catch(() => undefined);
        await dispatch.result(physical, 'sandbox.create', createResult);
        await expect(settlement).resolves.toMatchObject({ kind: 'sandbox.create' });
        expect(owner.receipts).toEqual([
          expect.objectContaining({
            sandboxId: createResult.sandboxId,
            providerNativeId: 'native-id',
          }),
        ]);
        return;
      }

      const runtime = nativeStorage.owner.readRuntimeTarget(targetId);
      if (runtime.state !== 'ready' || !runtime.value)
        throw new Error('Fixture RuntimeTarget is unavailable.');
      class CleanupExpectation {
        readonly kind = 'bridge.close' as const;
        readonly requestId = requestId;
        readonly originPhysicalEpoch = physicalEpoch;
        readonly cleanupTarget = { ...runtime.value! };
        #observations: unknown[] = [];

        get observations() {
          return this.#observations;
        }

        async consumeResult(result: Readonly<Record<string, unknown>>) {
          this.#observations.push(result);
        }

        async consumeUnknown() {
          this.#observations.push('unknown');
        }
      }
      const expectation = new CleanupExpectation();
      if (change.endsWith('poll-first receiver')) {
        const settlement = dispatch.expectResultOnly!([expectation]).catch(
          (error: unknown) => error
        );
        await expect(dispatch.poll(physical, 'storage.inspect')).rejects.toMatchObject({
          status: 409,
        });
        await expect(settlement).resolves.toMatchObject({ status: 409 });
        expect(expectation.observations).toEqual(['unknown']);
        return;
      }

      const signal = new AbortController();
      const consumeOriginal = vi.fn(async () => {});
      const pending = dispatch.effect({
        kind: 'bridge.close',
        requestId,
        input: { sandboxId: createResult.sandboxId, placement },
        cleanupCarriage: { target: runtime.value, assertCurrent() {}, admit() {} },
        signal: signal.signal,
        consumeResult: consumeOriginal,
      });
      void pending.catch(() => undefined);
      expect(await dispatch.poll(physical, 'bridge.close')).toMatchObject({ requestId });
      signal.abort();
      const settlement = dispatch.expectResultOnly!([expectation]);
      void settlement.catch(() => undefined);
      const result = { sandboxId: createResult.sandboxId, state: 'deleted' };
      await dispatch.result(physical, 'bridge.close', { requestId, ...result });
      await expect(settlement).resolves.toEqual({ kind: 'bridge.close', result });
      expect(consumeOriginal).toHaveBeenCalledExactlyOnceWith(result);
      expect(expectation.observations).toEqual([result]);
      return;
    }
    if (change.startsWith('review r2f direct import bytes')) {
      await nativeStorage.owner.writeStorageAttachment(
        { kind: 'bind-placement-native-id', original: placement!, providerNativeId: 'native-id' },
        owner
      );
      const body = change.endsWith('array') ? new Uint8Array([41]) : Buffer.from([41]);
      const operation = dispatch.effect(physical, {
        kind: 'reference.import',
        requestId: prepared.requestId!,
        input: {
          entryKind: 'file',
          sandboxId: placement!.providerAddress,
          slot: 'context',
          relativePath: 'fixture.txt',
          executable: false,
          byteLength: body.length,
          sha256: `sha256:${createHash('sha256').update(body).digest('hex')}`,
          body,
        },
      });
      body[0] = 42;
      expect(await operation).toBe(41);
      return;
    }
    if (change.startsWith('review r2g raw') || change.startsWith('review r2l raw')) {
      await nativeStorage.owner.writeStorageAttachment(
        { kind: 'bind-placement-native-id', original: placement!, providerNativeId: 'native-id' },
        owner
      );
      const expected = Buffer.from([41]);
      const vmValue = change.includes('foreign');
      const nodeValue = change.includes('Node');
      const view: Uint8Array = vmValue
        ? runInNewContext('new Uint8Array([0, 41, 0]).subarray(1, 2)')
        : nodeValue
          ? deserialize(serialize(Uint8Array.of(0, 41, 0).subarray(1, 2)))
          : Uint8Array.of(0, 41, 0).subarray(1, 2);
      const isSource = change.endsWith('source');
      const open = vi.fn(async function* () {
        yield view;
      });
      const abort = new AbortController();
      const beforeDelivery = () => () => {};
      const requestId = prepared.requestId!;
      const request = {
        kind: 'reference.import' as const,
        requestId,
        signal: abort.signal,
        beforeDelivery,
        input: {
          entryKind: 'file',
          sandboxId: placement!.providerAddress,
          slot: 'context',
          relativePath: 'fixture.txt',
          executable: false,
          byteLength: expected.byteLength,
          sha256: `sha256:${createHash('sha256').update(expected).digest('hex')}`,
          ...(isSource ? { source: { open } } : { body: view }),
        },
      };
      if (change.includes('raw direct')) {
        if (vmValue) {
          await expect(dispatch.effect(physical, request)).rejects.toMatchObject({ status: 400 });
          expect(received).toHaveLength(0);
          return;
        }
        await dispatch.effect(physical, request);
        const delivered = received[0] as typeof request;
        view[0] = 42;
        expect(delivered.input.body?.[0]).toBe(41);
        expect(delivered.signal).toBe(abort.signal);
        expect(delivered.beforeDelivery).toBe(beforeDelivery);
        return;
      }
      const outcome = dispatch.effect(request).then(
        () => 'resolved',
        (error) => error.status ?? 'rejected'
      );
      const poll = async () => {
        const stream = client!.request({
          ':method': 'POST',
          ':path': '/api/nanohost/transport/effects/reference.import',
        });
        const reply = once(stream, 'response');
        stream.end('{}');
        const [headers] = await reply;
        const chunks: Buffer[] = [];
        for await (const part of stream) chunks.push(Buffer.from(part));
        return {
          status: Number(headers[':status']),
          requestId: headers['x-openkit-request-id'],
          bytes: Buffer.concat(chunks),
        };
      };
      try {
        const first = await poll();
        if (vmValue && !isSource) {
          expect(first.status).toBe(204);
          expect(await outcome).toBe(400);
          expect(open).not.toHaveBeenCalled();
          return;
        }
        const second = await poll();
        const state = await Promise.race([
          outcome,
          new Promise<string>((resolve) => setImmediate(() => resolve('pending'))),
        ]);
        expect({ first, second: second.status, state, opens: open.mock.calls.length }).toEqual({
          first: { status: 200, requestId, bytes: expected },
          second: 204,
          state: 'pending',
          opens: Number(isSource),
        });
      } finally {
        abort.abort();
      }
      return;
    }
    const externalPlacement =
      change === 'review r2f external JSON placement' ||
      change === 'review r2f unchanged JSON placement' ||
      change === 'review r2l Node JSON placement copy';
    const externalReservation =
      change === 'review r2f external JSON reservation' ||
      change === 'review r2f unchanged JSON reservation' ||
      change === 'review r2l Node JSON reservation copy';
    if (
      change === 'review r2e queued input copy' ||
      change === 'review r2e queued reservation copy' ||
      externalPlacement ||
      externalReservation
    ) {
      const nodeValue = change.startsWith('review r2l Node JSON');
      const externalJson = <T>(value: T): T =>
        nodeValue
          ? deserialize(serialize(value))
          : runInNewContext('JSON.parse(encoded)', { encoded: JSON.stringify(value) });
      const copy = externalPlacement ? externalJson(placement!) : { ...placement! };
      const acknowledgement = {
        ...request.storageReservation,
        binding: externalReservation
          ? externalJson(request.storageReservation.binding)
          : { ...request.storageReservation.binding },
      };
      const abort = new AbortController();
      const queued = dispatch.effect({
        ...request,
        input: { ...request.input, placement: copy },
        storageReservation: acknowledgement,
        signal: abort.signal,
        beforeDelivery: () => () => {},
      });
      const ended = queued.then(
        () => 1,
        () => 2
      );
      try {
        if ((externalPlacement || externalReservation) && !nodeValue) {
          await expect(
            Promise.race([
              queued,
              new Promise<string>((resolve) => setImmediate(() => resolve('pending'))),
            ])
          ).rejects.toMatchObject({ status: 400 });
          expect(await dispatch.poll(physical, 'sandbox.create')).toBeNull();
          return;
        }
        if (
          change === 'review r2e queued input copy' ||
          change === 'review r2l Node JSON placement copy'
        )
          copy.createDeadline = new Date(Date.parse(copy.createDeadline) + 1).toISOString();
        if (
          change === 'review r2e queued reservation copy' ||
          change === 'review r2l Node JSON reservation copy'
        )
          acknowledgement.binding.attachmentGeneration++;
        const cmd = await dispatch.poll(physical, 'sandbox.create');
        const row = nativeStorage.owner.read((db) =>
          getWorkerStoragePlacement({ sqlite: db }, { createAttemptId: attempt.attemptId })
        );
        const original = Number(
          row.state === 'ready' &&
            row.value?.createDeadline === placement!.createDeadline &&
            row.value?.writerGeneration === placement!.writerGeneration
        );
        const state = await Promise.race([
          ended,
          new Promise<number>((r) => setImmediate(() => r(0))),
        ]);
        expect([Number(cmd !== null), original, state].join(',')).toBe('1,1,0');
      } finally {
        abort.abort();
      }
      return;
    }
    const resultOnlyCreateCase = [
      'probe settling same connection poll',
      'probe same Epoch completion on successor',
      'r2d cold consumer retry across poll',
      'r2d failed receipt retry across poll',
      'review r2e carriage read outage across poll',
      'review r2f pending receipt copy',
      'r2d undecodable original across poll',
      'r2d joined receipt across poll',
      'r2d joined receipt changed scope',
      'r2d repeat completed failure on successor',
      'probe completed then same',
      'probe completed while a different Create is pending',
      'probe completed then failure',
      'probe failed then success',
      'probe native ID bound length',
      'probe cold scoped history',
      'probe cold placement decode unavailable',
      'probe Epoch replaces settling Create',
      'review consumer retry',
      'review direct exclusion',
      'review queued exclusion',
      'result-only Create',
      'result-only Create failure result',
      'result-only failure without placement',
      'result-only failure after readiness conflict',
      'result-only contradictory receipts in flight',
    ].includes(change);
    const retryAcrossPoll =
      change === 'r2d cold consumer retry across poll' ||
      change === 'r2d failed receipt retry across poll';
    const joinedReceipt =
      change === 'r2d joined receipt across poll' || change === 'r2d joined receipt changed scope';
    if (resultOnlyCreateCase || change === 'non-Create result') {
      const releaseFirstConsumer = Promise.withResolvers<void>();
      let consumedGeneration: number | undefined;
      const consumeResult = vi.fn(async (..._args: unknown[]) => {
        if (change === 'review r2f pending receipt copy') {
          await releaseFirstConsumer.promise;
          consumedGeneration = (_args[0] as typeof createResult).storage.attachmentGeneration;
        }
        if (change === 'probe native ID bound length') {
          const observed = _args[0] as { providerNativeId: string };
          await nativeStorage.owner.writeStorageAttachment(
            {
              kind: 'bind-placement-native-id',
              original: placement!,
              providerNativeId: observed.providerNativeId,
            },
            owner
          );
        }
        if (
          (change === 'review consumer retry' || retryAcrossPoll) &&
          consumeResult.mock.calls.length === 1
        )
          throw new Error('temporary consumer read failure');
        if (
          change === 'probe Epoch replaces settling Create' ||
          change === 'probe settling same connection poll' ||
          change === 'probe same Epoch completion on successor' ||
          joinedReceipt ||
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
        if (change === 'probe cold placement decode unavailable') {
          const setSchemaVersion = (version: number) =>
            mutateAdmittedTestNanoHost(coreDb, (db) =>
              writePlacementRecordSchemaVersion(db, placement!.sandboxRuntimeId, version)
            );
          setSchemaVersion(2);
          const unavailable = await recoveredDispatch
            .result(physical, 'sandbox.create', receiptCreateResult)
            .then(
              () => 204,
              (error) => error.status ?? 0
            );
          const firstCalls = consumeResult.mock.calls.length;
          setSchemaVersion(1);
          await recoveredDispatch.result(physical, 'sandbox.create', receiptCreateResult);
          await wait;
          expect([unavailable, firstCalls, consumeResult.mock.calls.length]).toEqual([503, 0, 1]);
          return;
        }
        if (change === 'probe completed while a different Create is pending') {
          await recoveredDispatch.result(physical, 'sandbox.create', receiptCreateResult);
          await wait;
          const next = {
            kind: 'sandbox.create' as const,
            requestId: '8'.repeat(64),
            originPhysicalEpoch: physicalEpoch,
            consumeResult: vi.fn(),
          };
          void recoveredDispatch.expectResultOnly!([next]).catch(() => undefined);
          await recoveredDispatch.result(physical, 'sandbox.create', receiptCreateResult);
          expect(consumeResult).toHaveBeenCalledTimes(1);
          expect(next.consumeResult).not.toHaveBeenCalled();
          expect(() => recoveredDispatch.expectResultOnly!([next])).toThrow('conflicts');
          return;
        }
        if (change === 'probe cold scoped history') {
          mutateAdmittedTestNanoHost(coreDb, (db) => {
            const priorId = testEntityId('sbxi', 'prior-for-same-operation');
            clonePlacementRecordHistory(
              db,
              placement!.sandboxRuntimeId,
              {
                sandbox_runtime_id: priorId,
                provider_address: storageRecords.workerStorageProviderAddress(priorId),
                provider_workspace: 'other-workspace',
                create_attempt_id: testEntityId('attempt', 'separate-attempt'),
                origin_host_epoch_id: testEntityId('hepoch', 'separate-epoch'),
                release_proof_ref: 'historical-release',
                sandbox_binding_ref: 'prior-binding',
                sandbox_integration_binding_ref: 'prior-integration',
              },
              { rowId: -1 }
            );
            expect(readPlacementHistoryRuntimeIdForOperation(db, requestId)).toBe(priorId);
          });
          const ack = await recoveredDispatch
            .result(physical, 'sandbox.create', receiptCreateResult)
            .then(
              () => 204,
              (e) => e.status ?? 0
            );
          expect([ack, consumeResult.mock.calls.length].join(',')).toBe('204,1');
          return;
        }
        if (change === 'probe native ID bound length') {
          const invalid = await recoveredDispatch
            .result(physical, 'sandbox.create', {
              ...receiptCreateResult,
              providerNativeId: 'x'.repeat(513),
            })
            .then(
              () => 204,
              (e) => e.status ?? 0
            );
          const firstCalls = consumeResult.mock.calls.length;
          const valid = await recoveredDispatch
            .result(physical, 'sandbox.create', receiptCreateResult)
            .then(
              () => 204,
              (e) => e.status ?? 0
            );
          expect([invalid, firstCalls, valid, consumeResult.mock.calls.length].join(',')).toBe(
            '409,0,204,1'
          );
          return;
        }
        if (change === 'review r2f pending receipt copy') {
          const copy = { ...receiptCreateResult, storage: { ...receiptCreateResult.storage } };
          const completed = recoveredDispatch.result(physical, 'sandbox.create', copy);
          expect(consumeResult).toHaveBeenCalledTimes(1);
          copy.storage.attachmentGeneration++;
          releaseFirstConsumer.resolve();
          await completed;
          await expect(
            recoveredDispatch.result(physical, 'sandbox.create', receiptCreateResult)
          ).resolves.toBeUndefined();
          expect(consumedGeneration).toBe(receiptCreateResult.storage.attachmentGeneration);
          expect(consumeResult).toHaveBeenCalledTimes(1);
          return;
        }
        if (change === 'review r2e carriage read outage across poll') {
          const submit = () =>
            recoveredDispatch.result(physical, 'sandbox.create', receiptCreateResult).then(
              () => 204,
              (e) => e.status ?? 0
            );
          const outage = vi
            .spyOn(nativeStorage.owner, 'readRuntimeTarget')
            .mockImplementationOnce(() => {
              throw new Error('temporary storage read outage');
            });
          const first = await submit();
          outage.mockRestore();
          const polled = await recoveredDispatch.poll(physical, 'storage.inspect').then(
            (cmd) => (cmd ? 200 : 204),
            (e) => e.status ?? 0
          );
          const second = await submit();
          expect([first, polled, second, consumeResult.mock.calls.length].join(',')).toBe(
            '503,204,204,1'
          );
          return;
        }
        if (retryAcrossPoll || change === 'r2d undecodable original across poll') {
          const body =
            change === 'r2d failed receipt retry across poll'
              ? { requestId, failureCode: 'effect_failed' }
              : receiptCreateResult;
          const submit = () =>
            recoveredDispatch.result(physical, 'sandbox.create', body).then(
              () => 204,
              (error) => error.status ?? 0
            );
          const setVersion = (version: number) =>
            mutateAdmittedTestNanoHost(coreDb, (db) =>
              writePlacementRecordSchemaVersion(db, placement!.sandboxRuntimeId, version)
            );
          const undecodable = change === 'r2d undecodable original across poll';
          if (undecodable) setVersion(2);
          const first = await submit();
          if (undecodable) setVersion(1);
          const polled = await recoveredDispatch.poll(physical, 'storage.inspect').then(
            (command) => (command ? 200 : 204),
            (error) => error.status ?? 0
          );
          const second = await submit();
          expect([first, polled, second, consumeResult.mock.calls.length]).toEqual(
            undecodable ? [503, 204, 204, 1] : [0, 204, 204, 2]
          );
          return;
        }
        if (change === 'probe settling same connection poll') {
          const receipt = recoveredDispatch
            .result(physical, 'sandbox.create', receiptCreateResult)
            .then(
              () => 204,
              (e) => e.status ?? 0
            );
          await vi.waitFor(() => expect(consumeResult).toHaveBeenCalledTimes(1));
          const polled = await recoveredDispatch.poll(physical, 'sandbox.create').then(
            (x) => (x ? 200 : 204),
            (e) => e.status ?? 0
          );
          releaseFirstConsumer.resolve(undefined);
          const settled = await receipt;
          expect([polled, settled, consumeResult.mock.calls.length].join(',')).toBe('204,204,1');
          return;
        }
        if (
          [
            'probe completed then same',
            'probe completed then failure',
            'probe failed then success',
          ].includes(change)
        ) {
          const failed = { requestId, failureCode: 'effect_failed' };
          await recoveredDispatch.result(
            physical,
            'sandbox.create',
            change === 'probe failed then success' ? failed : receiptCreateResult
          );
          await wait.catch(() => {});
          expect(consumeResult.mock.calls.length).toBe(1);
          try {
            const second = recoveredDispatch.expectResultOnly!([
              {
                kind: 'sandbox.create',
                requestId,
                originPhysicalEpoch: physicalEpoch,
                consumeResult,
              },
            ]);
            void second.catch(() => {});
          } catch {
            /* an already completed registration may refuse to reopen */
          }
          const ack = await recoveredDispatch
            .result(
              physical,
              'sandbox.create',
              change === 'probe completed then failure' ? failed : receiptCreateResult
            )
            .then(
              () => 204,
              (e) => e.status ?? 0
            );
          expect([ack, consumeResult.mock.calls.length].join(',')).toBe(
            change === 'probe completed then same' ? '204,1' : '409,1'
          );
          return;
        }
        if (
          change === 'probe Epoch replaces settling Create' ||
          change === 'probe same Epoch completion on successor' ||
          joinedReceipt ||
          change === 'r2d repeat completed failure on successor'
        ) {
          const failure = { requestId, failureCode: 'effect_failed' };
          const original = recoveredDispatch
            .result(
              physical,
              'sandbox.create',
              change === 'r2d repeat completed failure on successor' ? failure : receiptCreateResult
            )
            .catch((error: unknown) => error);
          await vi.waitFor(() => expect(consumeResult).toHaveBeenCalledTimes(1));
          try {
            captured = Promise.withResolvers<object>();
            successorClient = connect(`http://127.0.0.1:${address.port}`);
            const successorProbe = successorClient.request({ ':path': '/' });
            successorProbe.resume();
            successorProbe.end();
            const successor = await captured.promise;
            await transitionAdmittedNanoHostRuntimeTarget(nativeStorage, allocation);
            authority.admit({ physicalConnection: successor, identityId, connectionGeneration: 2 });
            authority.fencePredecessor(identityId, 1);
            const replacementEpoch =
              change !== 'probe Epoch replaces settling Create'
                ? physicalEpoch
                : testEntityId('hepoch', 'c1-replacement');
            await recoveredDispatch.readiness!(
              successor,
              Buffer.from(
                JSON.stringify({
                  physicalEpoch: replacementEpoch,
                  ...provider,
                  ...(change === 'r2d joined receipt changed scope'
                    ? { providerWorkspace: 'other-workspace' }
                    : {}),
                })
              ),
              target
            );
            if (joinedReceipt) {
              const joined = recoveredDispatch
                .result(successor, 'sandbox.create', receiptCreateResult)
                .then(
                  () => 204,
                  (error) => error.status ?? 0
                );
              await new Promise((resolve) => setImmediate(resolve));
              const polling = change === 'r2d joined receipt across poll';
              const polled = polling
                ? await recoveredDispatch.poll(successor, 'storage.inspect').then(
                    (command) => (command ? 200 : 204),
                    (error) => error.status ?? 0
                  )
                : 0;
              releaseFirstConsumer.resolve(undefined);
              const originalStatus = await original;
              expect([
                polled,
                originalStatus?.status ?? 0,
                await joined,
                consumeResult.mock.calls.length,
              ]).toEqual(polling ? [204, 409, 204, 1] : [0, 409, 409, 1]);
              return;
            }
            if (change === 'r2d repeat completed failure on successor') {
              await original;
              const actualRead = nativeStorage.owner.readRuntimeTarget.bind(nativeStorage.owner);
              const submit = () =>
                recoveredDispatch.result(successor, 'sandbox.create', failure).then(
                  () => 204,
                  (error) => error.status ?? 0
                );
              let nested: Promise<number> | undefined;
              const reader = vi
                .spyOn(nativeStorage.owner, 'readRuntimeTarget')
                .mockImplementationOnce((id) => {
                  const result = actualRead(id);
                  nested = submit();
                  return result;
                });
              try {
                const outer = await submit();
                expect([outer, await nested].sort()).toEqual([204, 409]);
                expect(consumeResult).toHaveBeenCalledTimes(1);
              } finally {
                reader.mockRestore();
              }
              return;
            }
            if (change === 'probe same Epoch completion on successor') {
              releaseFirstConsumer.resolve(undefined);
              await expect(original).resolves.toMatchObject({ status: 409 });
              const ack = await recoveredDispatch
                .result(successor, 'sandbox.create', receiptCreateResult)
                .then(
                  () => 204,
                  (e) => e.status ?? 0
                );
              expect([ack, consumeResult.mock.calls.length].join(',')).toBe('204,1');
              return;
            }
            expect(await recoveredDispatch.poll(successor, 'sandbox.create')).toBeNull();
            await expect(wait).rejects.toThrow('origin physical Epoch');
            const next = {
              kind: 'sandbox.create' as const,
              requestId: '8'.repeat(64),
              originPhysicalEpoch: replacementEpoch,
              consumeResult: vi.fn(),
            };
            const replacement = recoveredDispatch.expectResultOnly!([next]);
            void replacement.catch(() => undefined);
            releaseFirstConsumer.resolve(undefined);
            await expect(original).resolves.toMatchObject({ status: 409 });
            expect(() => recoveredDispatch.expectResultOnly!([next])).toThrow('conflicts');
            await expect(
              recoveredDispatch.result(successor, 'sandbox.create', receiptCreateResult)
            ).rejects.toMatchObject({ status: 409 });
            expect(next.consumeResult).not.toHaveBeenCalled();
            return;
          } finally {
            releaseFirstConsumer.resolve(undefined);
          }
        }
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
    if (change.startsWith('probe reentrant')) {
      const outerDirect = change === 'probe reentrant direct entry';
      const abort = new AbortController();
      const sched = { ...request, signal: abort.signal };
      const outerOwns = () =>
        outerDirect ? dispatch.effect(physical, sched) : dispatch.effect(sched);
      const nestedOwns = () =>
        outerDirect ? dispatch.effect(sched) : dispatch.effect(physical, sched);
      const read = nativeStorage.owner.readRuntimeTarget.bind(nativeStorage.owner);
      let nested: Promise<unknown> | undefined;
      const spy = vi
        .spyOn(nativeStorage.owner, 'readRuntimeTarget')
        .mockImplementationOnce((id) => {
          const value = read(id);
          nested = nestedOwns();
          return value;
        });
      try {
        const first = outerOwns();
        const classify = (op: Promise<unknown>) =>
          Promise.race([
            op.then(
              () => 1,
              (e) =>
                e instanceof NanoHostEffectNotEnqueuedError &&
                e.operation === 'sandbox.create' &&
                e.requestId === request.requestId
                  ? 2
                  : 3
            ),
            new Promise<number>((resolve) => setImmediate(() => resolve(4))),
          ]);
        const result = await Promise.all([classify(first), classify(nested!)]);
        expect(result.join(',')).toBe(outerDirect ? '1,2' : '4,2');
      } finally {
        spy.mockRestore();
        abort.abort();
      }
      return;
    }
    if (change.startsWith('probe route') || change === 'probe exact placement decode unavailable') {
      const raw = change.startsWith('probe route raw');
      const unrelated = change.endsWith('unrelated history');
      let sourceFails = false;
      const op = raw ? 'reference.import' : 'sandbox.create';
      const requestId = prepared.requestId!;
      const bytes = Buffer.from('fixture bytes');
      let refuseOwner = false;
      let commandWrites = 0;
      const poll = async () => {
        const stream = client!.request({
          ':method': 'POST',
          ':path': `/api/nanohost/transport/effects/${op}`,
          'content-type': 'application/json',
        });
        const reply = once(stream, 'response');
        stream.end('{}');
        const [headers] = await reply;
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        if (headers[':status'] === 200) commandWrites += 1;
        return { status: headers[':status'], headers, body: Buffer.concat(chunks) };
      };
      const consumeResult = vi.fn();
      const pending = dispatch.effect({
        ...(raw
          ? {
              requestId,
              kind: 'reference.import',
              input: {
                entryKind: 'file',
                sandboxId: placement!.providerAddress,
                slot: 'context',
                relativePath: 'fixture.txt',
                executable: false,
                byteLength: bytes.length,
                sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
                ...(change === 'probe route raw initial source'
                  ? {
                      source: {
                        async *open() {
                          if (sourceFails) throw new Error('Temporary read unavailable');
                          yield bytes;
                        },
                      },
                    }
                  : { body: bytes }),
              },
            }
          : request),
        beforeDelivery:
          change === 'probe route JSON missing owner proof'
            ? undefined
            : () => {
                if (refuseOwner) throw new Error('Transient owner read');
                if (change === 'probe route JSON repeated exposure denial') exposureDenied = true;
                return () => {};
              },
        consumeResult,
      });
      if (raw) {
        const beforeBind = await poll();
        expect(beforeBind.status).toBe(503);
        expect(beforeBind.headers['x-openkit-request-id']).toBeUndefined();
        expect(commandWrites).toBe(0);
        await nativeStorage.owner.writeStorageAttachment(
          {
            kind: 'bind-placement-native-id',
            original: placement!,
            providerNativeId: 'native-id',
          },
          owner
        );
        refuseOwner = change === 'probe route raw';
      }
      const gate = new Int32Array(placementCommit.gate);
      const rewrite =
        change !== 'probe route JSON'
          ? undefined
          : (() => {
              Buffer.from(attempt.attemptId, 'ascii').copy(Buffer.from(placementCommit.attempt));
              Atomics.store(gate, 0, 1);
              return nativeStorage.owner.writeStorageReservation(command, owner);
            })();
      if (change === 'probe route JSON')
        await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(1), { timeout: 5000 });
      exposureFails = change.endsWith('exposure');
      sourceFails = change === 'probe route raw initial source';
      if (unrelated)
        mutateAdmittedTestNanoHost(coreDb, (db) => {
          const historical = testEntityId('sbxi', 'other-history');
          clonePlacementRecordHistory(db, placement!.sandboxRuntimeId, {
            sandbox_runtime_id: historical,
            provider_address: storageRecords.workerStorageProviderAddress(historical),
            create_attempt_id: testEntityId('attempt', 'other-history'),
            create_operation_id: '7'.repeat(64),
            sandbox_binding_ref: 'prior-binding',
            sandbox_integration_binding_ref: 'prior-integration',
            release_proof_ref: 'prior-release',
            schema_version: 2,
          });
        });
      const setSchemaVersion = (version: number) =>
        mutateAdmittedTestNanoHost(coreDb, (db) =>
          writePlacementRecordSchemaVersion(db, placement!.sandboxRuntimeId, version)
        );
      const undecodable = change === 'probe exact placement decode unavailable';
      if (undecodable) setSchemaVersion(2);
      const retry = await poll();
      if (undecodable) setSchemaVersion(1);
      exposureFails = sourceFails = false;
      if (
        change === 'probe route JSON repeated exposure denial' ||
        change === 'probe route JSON missing owner proof'
      ) {
        expect(retry.status).toBe(change === 'probe route JSON missing owner proof' ? 409 : 403);
        expect(commandWrites).toBe(0);
        expect(consumeResult).not.toHaveBeenCalled();
        return;
      }
      if (unrelated) {
        expect(retry.status).toBe(200);
        expect((await poll()).status).toBe(204);
        expect(commandWrites).toBe(1);
        return;
      }
      expect(retry.status).toBe(503);
      expect(retry.headers['x-openkit-request-id']).toBeUndefined();
      expect(commandWrites).toBe(0);
      expect(consumeResult).not.toHaveBeenCalled();
      refuseOwner = false;
      Atomics.store(gate, 2, 1);
      Atomics.notify(gate, 2);
      await rewrite;
      const delivered = await poll();
      expect(delivered.status).toBe(200);
      expect(commandWrites).toBe(1);
      if (raw) {
        expect(delivered.body).toEqual(bytes);
        await dispatch.result(physical, op, {
          requestId,
          byteLength: bytes.length,
          reference: `sandbox://${placement!.providerAddress}/context/fixture.txt`,
        });
      } else {
        expect(JSON.parse(delivered.body.toString()).requestId).toBe(requestId);
        await dispatch.result(physical, op, createResult);
      }
      await pending;
      expect(consumeResult).toHaveBeenCalledTimes(1);
      expect((await poll()).status).toBe(204);
      expect(
        [retry.status, delivered.status, commandWrites, consumeResult.mock.calls.length].join(',')
      ).toBe('503,200,1,1');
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
    if (change === 'original closes before first write') {
      const before = nativeStorage.owner.read((sqlite) => ({
        placement: getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId }),
        binding: storageRecords.getWorkerStorageBinding(
          { sqlite },
          { storageRef: facts.storageRef }
        ),
      }));
      expect(before).toMatchObject({ state: 'ready', value: { placement } });
      const pending = dispatch.effect({ ...request, beforeDelivery: () => () => {} });
      const refused = pending.catch((error: unknown) => error);
      let writes = 0;
      let sawBeforeWrite = false;
      const command = await dispatch.poll(
        physical,
        'sandbox.create',
        undefined,
        () => {},
        async (_command, commit) => {
          sawBeforeWrite = true;
          await markSchedulerExecutionAttemptClosing(coreDb, {
            attemptId: attempt.attemptId,
            cause: 'turn-start-failed',
          });
          expect(requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase).toBe('closing');
          return commit(() => {
            writes += 1;
          });
        }
      );
      expect(sawBeforeWrite).toBe(true);
      expect(writes, 'closed original must write zero Create bytes').toBe(0);
      expect(command).toBeNull();
      expect(await refused).toMatchObject({
        status: 409,
        message: 'NanoHost original Create ingress is closed.',
      });
      expect(
        nativeStorage.owner.read((sqlite) => ({
          placement: getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId }),
          binding: storageRecords.getWorkerStorageBinding(
            { sqlite },
            { storageRef: facts.storageRef }
          ),
        }))
      ).toEqual(before);
      return;
    }
    if (change === 'first write wins before original closure') {
      const consumeResult = vi.fn(async () => {});
      const beforeDelivery = () => () => {};
      const pending = dispatch.effect({ ...request, beforeDelivery, consumeResult });
      void pending.catch(() => undefined);
      let writes = 0;
      const write = async (_body: unknown, commit: (write: () => void) => Promise<boolean>) =>
        commit(() => {
          writes += 1;
        });
      expect(
        await dispatch.poll(physical, 'sandbox.create', undefined, () => {}, write)
      ).toMatchObject({ requestId: prepared.requestId });
      await expect(
        dispatch.poll(physical, 'sandbox.create', undefined, () => {}, write)
      ).resolves.toBeNull();
      expect(writes).toBe(1);
      expect(consumeResult).not.toHaveBeenCalled();
      const replay = await nativeStorage.owner.writeStorageReservation(command, owner);
      expect(replay).toEqual({ firstCommit: false, binding: first.binding });
      const reopened = createNanoHostSessionDispatch({ coreDb, sessionAuthority: authority });
      await reopened.readiness!(
        physical,
        Buffer.from(JSON.stringify({ physicalEpoch, ...provider })),
        target
      );
      const replayed = reopened.effect({ ...request, storageReservation: replay, beforeDelivery });
      void replayed.catch(() => undefined);
      await expect(
        reopened.poll(physical, 'sandbox.create', undefined, () => {}, write)
      ).resolves.toBeNull();
      expect(writes, 'reservation readback must not open a second Create').toBe(1);
      await expect(replayed).rejects.toMatchObject({ status: 409 });
      await markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: attempt.attemptId,
        cause: 'turn-start-failed',
      });
      expect(requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase).toBe('closing');
      const held = await nativeStorage.owner
        .reserveStoragePurge(
          {
            kind: 'purge-pending',
            storageRef: facts.storageRef,
            expectedRevision: first.binding.revision,
            schedulerRows: storageRecords.workerStorageSchedulerRows(
              coreDb,
              facts.storageRef,
              workspaceId
            ),
          },
          () => true
        )
        .catch((error: unknown) => error);
      expect(held).toMatchObject({ code: 'purge_blocked' });
      expect(
        nativeStorage.owner.read((sqlite) =>
          getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId })
        )
      ).toEqual({ state: 'ready', value: placement });
      expect(consumeResult).not.toHaveBeenCalled();
      await dispatch.result(physical, 'sandbox.create', createResult);
      await pending;
      expect(consumeResult).toHaveBeenCalledTimes(1);
      expect(writes).toBe(1);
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
      change === 'probe live Epoch replacement' ||
      change.includes('after completed ') ||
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
            if (change === 'probe live Epoch replacement' || change.startsWith('review repeated'))
              await release.promise;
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
        if (change.includes('after completed ')) {
          const success = change === 'r2d producer after completed success';
          const outcome = success
            ? result
            : { requestId: result.requestId, failureCode: 'effect_failed' };
          await dispatch.result(physical, 'sandbox.create', outcome);
          expect(await pending).toHaveProperty(success ? 'value' : 'error');
          const direct = change === 'r2d direct after completed failure';
          const nextConsumer = vi.fn(async () => {});
          const next = direct
            ? dispatch.effect(physical, request)
            : dispatch.effect({
                ...request,
                beforeDelivery: () => () => {},
                consumeResult: nextConsumer,
              });
          const status = next.then(
            () => 'accepted',
            (error) =>
              error instanceof NanoHostEffectNotEnqueuedError &&
              error.operation === 'sandbox.create' &&
              error.requestId === request.requestId
                ? 'excluded'
                : 'other error'
          );
          const polled = await dispatch.poll(physical, 'sandbox.create').then(
            (command) => (command ? 200 : 204),
            (error) => error.status ?? 0
          );
          const ack = direct
            ? 0
            : await dispatch.result(physical, 'sandbox.create', outcome).then(
                () => 204,
                (error) => error.status ?? 0
              );
          const end = await Promise.race([
            status,
            new Promise((resolve) => setImmediate(() => resolve('pending'))),
          ]);
          expect([polled, ack, end, received.length]).toEqual([
            204,
            direct ? 0 : success ? 204 : 409,
            'excluded',
            1,
          ]);
          expect(consumeCount).toBe(1);
          expect(nextConsumer).not.toHaveBeenCalled();
          return;
        }
        if (change === 'probe live Epoch replacement') {
          const lifecycle = () =>
            nativeStorage.owner.read((db) =>
              readPlacementLifecycleColumn(db, placement!.sandboxRuntimeId)
            );
          const before = lifecycle();
          expect(before.state).toBe('ready');
          const receipt = dispatch.result(physical, 'sandbox.create', result).then(
            () => 204,
            (e) => e.status ?? 0
          );
          await vi.waitFor(() => expect(consumeCount).toBe(1));
          try {
            captured = Promise.withResolvers<object>();
            successorClient = connect(`http://127.0.0.1:${address.port}`);
            const open = successorClient.request({ ':path': '/' });
            open.resume();
            open.end();
            const successor = await captured.promise;
            await transitionAdmittedNanoHostRuntimeTarget(nativeStorage, allocation);
            authority.admit({ physicalConnection: successor, identityId, connectionGeneration: 2 });
            authority.fencePredecessor(identityId, 1);
            const epoch = testEntityId('hepoch', 'replacement');
            await dispatch.readiness!(
              successor,
              Buffer.from(JSON.stringify({ physicalEpoch: epoch, ...provider })),
              target
            );
            const poll = await dispatch.poll(successor, 'sandbox.create').then(
              () => 204,
              (e) => e.status ?? 0
            );
            const next = {
              kind: 'sandbox.create' as const,
              requestId: '8'.repeat(64),
              originPhysicalEpoch: epoch,
              consumeResult: vi.fn(),
            };
            const replacement = dispatch.expectResultOnly!([next]);
            void replacement.catch(() => {});
            release.resolve(undefined);
            expect(poll).toBe(409);
            expect(await receipt).toBe(409);
            expect(await pending).toHaveProperty('error');
            expect(() => dispatch.expectResultOnly!([next])).toThrow('conflicts');
            expect(lifecycle()).toEqual(before);
            expect(next.consumeResult).not.toHaveBeenCalled();
          } finally {
            release.resolve(undefined);
          }
          return;
        }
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
    await shutdownTestStoreWorker();
    closeTestCoreDb(coreDb);
    rmSync(root, { recursive: true, force: true });
  }
});
