/// <reference lib="es2024.promise" />
import { createHash } from 'node:crypto';
import fs, { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { ActorRefSchema, deriveEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { buildWorkerCanonicalTerminalEventRecord as terminalEvent } from '@openkit/worker-protocol';
import { expect, vi } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import type { FsStore } from '../lib/store.js';
import { requireAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { createExecutionStepJournalReader } from '../runtime/execution-journal.js';
import type { ExecutionJournalRef } from '../runtime/execution-step-journal.js';
import { runIdempotentCommand } from '../runtime/idempotent-command.js';
import * as harnessOwner from '../runtime/nanohost-harness.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
import { runSchedulerDispatchLoop } from '../runtime/scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import type { TurnExecutor } from '../runtime/types.js';
import { getWorkerCheckpoint } from '../runtime/worker-checkpoints.js';
import { getWorkerControlAcceptedFinalStatus } from '../runtime/worker-control-records.js';
import { WorkerGovernanceCapacityUnavailableError } from '../runtime/worker-governance-backend.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { configuredFileStorageAdmission } from '../storage/configured-file-admission.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type openCoreDb, openWorkspaceDb } from '../storage/db.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from './admitted-nanohost.js';
import { TEST_NANOHOST_PROVIDER_READINESS } from './nanohost-provider-readiness.js';
import { recordTestNativeRuntimeTarget } from './native-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './release-identity.js';

/**
 * Models the peer; native owners fence delivery and release; interrupted finals follow real commands.
 * @param coreDb Caller-owned migrated Core database for this fixture lifetime.
 * @param store Caller-created Demo store sharing the same data root.
 * @param options Shared runtime configuration, optional Core build identity and outside peer Git checkout report.
 * @param outside Opaque outside peer facts retained across sequential stopped controllers.
 * @returns Outside facts, native executor, per-Turn gates, effects, runtime, admission, gateway and stop.
 */
export async function createNativeTaskAdmissionFixture(
  coreDb: ReturnType<typeof openCoreDb>,
  store: FsStore,
  options: Pick<
    NonNullable<Parameters<typeof createConfiguredWorkerLifecycleRuntime>[0]>,
    | 'readRuntimeConfig'
    | 'releaseIdentity'
    | 'vaultBackend'
    | 'policyInterception'
    | 'goalTaskPolicy'
    | 'nanoHostSessionDispatch'
    | 'workerControlGateway'
  > & {
    /** Outside checkout HEAD/tree; Core verifies its commit against the admitted source pin. */
    workspaceGitBaseline?: { commit: string; tree: string };
    /** Models a stale Harness interrupt after observing the exact cancellation before polling. */
    beforeStaleInterruptPoll?: () => Promise<void>;
    /**
     * Models the Worker control client, which retries an ambiguous final status failure once with the
     * exact same envelope. The default fixture Worker posts its final once.
     */
    retryAmbiguousFinal?: boolean;
    /** Leaves target readiness to the fixture's authenticated Host connection. */
    hostReportsReadiness?: true;
    /** Reports a settled, non-reusable terminal inspection on the original binding. */
    requireTerminalSessionClose?: () => boolean;
    /** Overrides `session.inspect` `childState` for rows modeling a live resident proof. */
    terminalInspectChildState?: 'absent' | 'running';
    /**
     * Overrides `session.inspect` handle state for rows modeling an exited Codex child
     * (`childState: 'absent'`, `state: 'failed'` -> `nativeHandleState: 'unknown', nativeHandleDigest: null`,
     * packages/worker-shim/src/harness.ts:506-509,540-560,725,913-920;
     * packages/worker-shim/src/adapters/codex.ts:620-632,654-657).
     */
    terminalInspectHandleState?: 'ready' | 'unknown';
    /**
     * Models a fresh Codex session where `session.open` and the first `turn.start` reply
     * `nativeHandleState: 'pending'` with `nativeHandleDigest: null` before supply bind creates
     * the native thread (packages/worker-shim/src/adapters/codex.ts:466-467,654-677,758-815,1313-1346;
     * packages/worker-shim/src/harness.ts:493-516,763-767,906-933).
     */
    freshCodexStart?: true;
    /** Delegates only interrupt refusal to the receiving Harness under test. */
    interruptRefusal?: (
      command: harnessOwner.NanoHostHarnessCommand
    ) => Promise<'stale' | 'conflict' | 'cleanup_required'>;
    /**
     * Optional real Worker consumer for a component fixture. Image/transport facts
     * remain the explicit outside peer; Harness results and file bytes do not.
     */
    actualWorker?: {
      /** Delivers the real admitted command and returns only its actual Harness result. */
      handle(
        command: harnessOwner.NanoHostHarnessCommand,
        integrationBindingRef: string
      ): Promise<import('../runtime/nanohost-harness.js').NanoHostHarnessResult>;
      /** Owns the conditional outside peer and actual bridge, file and Git effects. */
      effect(request: NanoHostSessionEffectRequest): Promise<unknown>;
      /** Calls the actual Core transport admission owner on its native H2 connection. */
      route: NanoHostSessionDispatch['route'];
    };
  } = {},
  outside = {
    bindings: new Map<string, Map<string, { state: string; turnId: string | null }>>(),
    integrationBindingRef: undefined as string | undefined,
    transcripts: new Map<
      string,
      {
        input: string;
        events: unknown[];
        lineage: Parameters<typeof getWorkerControlAcceptedFinalStatus>[1];
      }
    >(),
    effects: [] as NanoHostSessionEffectRequest[],
    peerFaults: {
      failedFinal: false,
      failFileExport: false,
      closeRefusal: undefined as 'cleanup_required' | 'conflict' | undefined,
      failSandboxDelete: false,
      failedExportPaths: [] as string[],
    },
  }
) {
  if (!options.hostReportsReadiness) await recordTestNativeRuntimeTarget(coreDb);
  const fileAdmission =
    getControlStoreWorkerClient().getFileStorageAdmission(coreDb.dataRoot) ??
    configuredFileStorageAdmission(coreDb.dataRoot);
  const startup = observeNativeTaskStartup(store);
  const admitted = options.hostReportsReadiness
    ? await openAdmittedTestNanoHost(coreDb)
    : await reopenAdmittedTestNanoHost(coreDb);
  const { owner } = admitted.value;
  const harnessWriter = owner.harnessTurnLifecycle;
  const workerControlGateway =
    options.workerControlGateway ?? createDefaultWorkerControlGateway(coreDb, undefined, admitted);
  const readFinal = (lineage: Parameters<typeof getWorkerControlAcceptedFinalStatus>[1]) =>
    readAdmittedTestNanoHost(coreDb, (sqlite) =>
      getWorkerControlAcceptedFinalStatus({ sqlite }, lineage)
    );
  const steerCalls: import('../runtime/nanohost-harness.js').NanoHostHarnessCommand[] = [];
  const completion = Promise.withResolvers<void>();
  const launched = Promise.withResolvers<void>();
  const observedExecution = Promise.withResolvers<void>();
  type Lineage = Parameters<typeof workerControlGateway.recordFinalStatus>[0]['lineage'];
  type Gate = ReturnType<typeof Promise.withResolvers<void>>;
  const executions = new Map<
    string,
    {
      completion: Gate;
      launched: Gate;
      observed: Gate;
      execution?: Promise<void>;
      input: string;
      context?: Parameters<TurnExecutor['startTurn']>[3];
      ownerStore?: FsStore;
      lineage?: Lineage;
      workerControlToken?: string;
      events: unknown[];
      settled: boolean;
      started: boolean;
      acceptedStart?: boolean;
      reportFinal?: (interrupted: boolean) => Promise<void>;
      reported?: boolean;
      failure?: unknown;
      interrupt?: Promise<void>;
      delivery?: Promise<void>;
    }
  >();
  /** Keeps separate ephemeral gates for the exact Turn that its real admission will execute. */
  const executionFor = (turnId: string) => {
    if (stopped) throw new Error('Native peer is stopped.');
    let turn = executions.get(turnId);
    if (!turn) {
      store.getTurnById(turnId);
      turn = {
        completion: executions.size ? Promise.withResolvers<void>() : completion,
        launched: executions.size ? Promise.withResolvers<void>() : launched,
        observed: executions.size ? Promise.withResolvers<void>() : observedExecution,
        input: '',
        events: [],
        settled: false,
        started: false,
      };
      void turn.launched.promise.catch(() => undefined);
      executions.set(turnId, turn);
    }
    return turn;
  };
  let stopped = false;
  let restoration: Promise<void> | undefined;
  const pendingAdmissions = new Map<Promise<void>, (reason: Error) => void>();
  let peerFailure: unknown;
  // The outside peer retains accepted facts across sequential stopped Core controllers.
  const { bindings, transcripts, effects, peerFaults } = outside;
  const journalRefs = new Map<string, ExecutionJournalRef>();
  const writeIntent = store.writeWorkspaceExecutionJournalIntent.bind(store);
  const journalObservation = vi
    .spyOn(store, 'writeWorkspaceExecutionJournalIntent')
    .mockImplementation(async (...args) => {
      const invocation = await writeIntent(...args);
      journalRefs.set(args[1].execution.workId, invocation.ref.execution);
      return invocation;
    });
  void launched.promise.catch(() => undefined);
  const unsupported = () => Promise.reject(new Error('Native peer operation is not admitted.'));
  // Only placement effects are modeled. Supplied private routing and physical checks remain real.
  const peerDispatch: NanoHostSessionDispatch = {
    readAcceptedProviderReadiness(target) {
      if (stopped) throw Object.assign(new Error('Native peer is stopped.'), { status: 503 });
      const selected = { ...target };
      const assertCurrent = () => {
        if (stopped) throw Object.assign(new Error('Native peer is stopped.'), { status: 503 });
        const current = owner.readRuntimeTarget(selected.targetId);
        if (current.state !== 'ready')
          throw Object.assign(new Error('NanoHost provider readiness is unavailable.'), {
            status: 503,
          });
        const record = current.value;
        if (
          !record?.ready ||
          record.identityId !== selected.identityId ||
          record.deploymentId !== selected.deploymentId ||
          record.targetId !== selected.targetId ||
          record.connectionGeneration !== selected.connectionGeneration ||
          record.physicalEpoch !== selected.physicalEpoch
        )
          throw Object.assign(new Error('NanoHost provider readiness authority changed.'), {
            status: 409,
          });
      };
      assertCurrent();
      return Object.freeze({
        ...TEST_NANOHOST_PROVIDER_READINESS,
        assertCurrent,
      });
    },
    async effect(requestOrConnection: object, carried?: NanoHostSessionEffectRequest) {
      if (stopped) throw new Error('Native peer is stopped.');
      const request = carried ?? (requestOrConnection as NanoHostSessionEffectRequest);
      if (
        !options.actualWorker &&
        request.cleanupCarriage &&
        (request.kind === 'bridge.close' || request.kind === 'sandbox.delete')
      ) {
        if (!request.requestId) throw new Error('Claimed cleanup has no original command ID.');
        request.cleanupCarriage.admit({ kind: request.kind, requestId: request.requestId });
      }
      effects.push(request);
      if (options.actualWorker) {
        const result = await options.actualWorker.effect(request);
        // Command polling needs the Core-selected bridge locator, even when
        // a real component owns connection establishment and its result.
        if (request.kind === 'bridge.open') {
          const ref = request.input.sandboxIntegrationBindingRef;
          if (typeof ref !== 'string' || !ref)
            throw new Error('Actual bridge lacks its Core-selected Integration binding.');
          outside.integrationBindingRef = ref;
          available.resolve();
        } else if (request.kind === 'bridge.close' || request.kind === 'sandbox.delete') {
          outside.integrationBindingRef = undefined;
        }
        return result;
      }
      // Stock reply: apps/nanohost/src/main.rs:822-828; guard: epoch_coordinator.rs:3538-3579.
      if (request.kind === 'image.acquire') return { digest: request.input.imageReference };
      // Stock reply: apps/nanohost/src/main.rs:1022-1024; guard: epoch_coordinator.rs:2815-2819.
      if (request.kind === 'image.inspect')
        return {
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          digest: request.input.imageDigest,
          environmentDefaults: {
            defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
            values: {},
          },
          platform: { architecture: 'amd64', os: 'linux' },
          storageLayout: {
            family: 'openkit-worker',
            gid: 1000,
            uid: 1000,
            version: '1',
            workingDirectory: '/tmp/openkit-bootstrap',
            targets: ['/openkit/threads', '/sandbox', '/workspace'].map((target) => ({ target })),
          },
        };
      // Stock reply: apps/nanohost/src/main.rs:746-781; guard: epoch_coordinator.rs:3054-3167,3217-3363.
      if (request.kind === 'sandbox.create') {
        const storage = request.input.storage as { targets: object[] };
        const placement = request.input.placement as
          | {
              readonly providerAddress: string;
              readonly runtimeTargetId: string;
              readonly sandboxRuntimeId: string;
            }
          | undefined;
        const result = {
          sandboxId: placement?.providerAddress ?? request.input.sandboxId,
          state: placement ? placement.providerAddress : 'created',
          providerNativeId: `native-${placement?.sandboxRuntimeId ?? request.requestId ?? 'sandbox'}`,
          storage: {
            ...storage,
            targets: storage.targets.map((target) => ({ ...target, initialized: true })),
          },
        };
        if (placement && request.consumeResult) {
          const target = owner.readRuntimeTarget(placement.runtimeTargetId);
          if (target.state !== 'ready' || !target.value?.ready)
            throw new Error('Native peer Sandbox create has no ready RuntimeTarget.');
          await request.consumeResult(result, {
            connectionGeneration: target.value.connectionGeneration,
          });
        }
        return result;
      }
      // Stock reply: apps/nanohost/src/main.rs:783-821; guard: epoch_coordinator.rs:3261-3382.
      if (request.kind === 'bridge.open') {
        const ref = request.input.sandboxIntegrationBindingRef;
        if (typeof ref !== 'string' || !ref)
          throw new Error('Native bridge request lacks its actual Integration binding.');
        outside.integrationBindingRef = ref;
        return { accepted: true, integrationReady: true, state: 'open' };
      }
      if (request.kind === 'reference.import')
        // Stock reply: apps/nanohost/src/main.rs:999-1019, epoch_coordinator.rs:3883-3892;
        // state guard: epoch_coordinator.rs:3785-3900 (current ready Sandbox and verified staging).
        return {
          byteLength: request.input.entryKind === 'directory' ? 0 : request.input.byteLength,
          reference: `sandbox://${String(request.input.sandboxId)}/${String(request.input.slot)}/${String(request.input.relativePath)}`,
          ...(request.input.slot === 'runtime-credential' ||
          request.input.slot === 'runtime-credential-replace'
            ? {
                credentialProtection: {
                  ephemeral: true,
                  outsideRetainedStorage: true,
                  excludedFromCapture: true,
                  excludedFromExport: true,
                },
              }
            : {}),
        };
      // Stock replies: baseline apps/nanohost/src/main.rs:1047-1053, workspace_collect.rs:990-996;
      // non-baseline no_new_head workspace_collect.rs:1024-1037;
      // guard: resolve_collection at epoch_coordinator.rs:2777-2789 (called from workspace_collect.rs:491).
      if (request.kind === 'workspace.collect')
        return request.input.mode === 'baseline'
          ? {
              requestId: request.requestId,
              outcome: 'baseline',
              head: {
                tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
              },
            }
          : { requestId: request.requestId, outcome: 'no_new_head', unstable: false };
      // Stock reply: apps/nanohost/src/main.rs:903-982; guard: epoch_coordinator.rs:4007-4119.
      if (request.kind === 'file.export') {
        const transcript = [...transcripts.values()].find(
          (candidate) => candidate.lineage.packageSnapshotId === request.input.packageSnapshotId
        );
        if (!transcript) throw new Error('Native trial has no submitted Turn.');
        const { lineage: nativeLineage, events: nativeEvents, input: nativeInput } = transcript;
        if (peerFaults.failFileExport && readFinal(nativeLineage)?.status === 'failed') {
          peerFaults.failedExportPaths.push(String(request.input.relativePath));
          throw new Error('Controlled required native export loss.');
        }
        const relativePath = String(request.input.relativePath);
        const records = relativePath.endsWith('/events.jsonl')
          ? nativeEvents
          : relativePath.endsWith('/items.jsonl')
            ? [
                {
                  schemaVersion: 1,
                  kind: 'item',
                  sequence: 1,
                  lineage: nativeLineage,
                  item: { type: 'assistant-message', status: 'completed', text: nativeInput },
                },
              ]
            : undefined;
        if (!records) throw new Error('Unexpected native trial export.');
        const bytes = Buffer.from(`${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
        const stagingPath = join(mkdtempSync(join(coreDb.dataRoot, 'peer-')), 'capture');
        fs.writeFileSync(stagingPath, bytes);
        return {
          stagingPath,
          byteLength: bytes.length,
          sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        };
      }
      if (request.kind === 'bridge.close' || request.kind === 'sandbox.delete') {
        if (request.kind === 'sandbox.delete' && peerFaults.failSandboxDelete)
          throw new Error('Controlled native Sandbox deletion result loss.');
        if (request.kind === 'sandbox.delete')
          for (const harness of bindings.values())
            for (const binding of harness.values()) binding.state = 'closed';
        outside.integrationBindingRef = undefined;
        return request.kind === 'sandbox.delete'
          ? { state: 'deleted', sandboxId: request.input.sandboxId }
          : { state: 'deleted' };
      }
      throw new Error(`Unexpected native Mode trial effect: ${request.kind}`);
    },
    poll: async () => null,
    async result() {},
    route: options.actualWorker?.route ?? unsupported,
    fileExportResult: unsupported,
    workspaceCollectResult: unsupported,
    imageBuildInput: unsupported,
  };
  const sessionDispatch = options.nanoHostSessionDispatch ?? peerDispatch;
  if (options.nanoHostSessionDispatch) sessionDispatch.effect = peerDispatch.effect;
  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: options.releaseIdentity ?? TEST_WORKER_RELEASE_IDENTITY,
    coreDb,
    store,
    fileAdmission,
    workerControlGateway,
    ...(options.goalTaskPolicy ? { goalTaskPolicy: options.goalTaskPolicy } : {}),
    ...(options.policyInterception ? { policyInterception: options.policyInterception } : {}),
    ...(options.vaultBackend ? { vaultBackend: options.vaultBackend } : {}),
    env: {},
    readRuntimeConfig:
      options.readRuntimeConfig ??
      (() =>
        createInMemoryRuntimeConfigSnapshot({
          dataRoot: coreDb.dataRoot,
          workspaceConfigs: loadRuntimeConfig(coreDb.dataRoot).workspaceConfigs,
        })),
    nanoHostSessionDispatch: sessionDispatch,
    nanoHostRecovery: {
      owner: { state: 'ready', value: owner },
      admitSubmission: owner.firstSubmission,
      readWorkerCompletion: owner.readWorkerCompletion,
      harnessTurnLifecycle: harnessWriter,
      // Same idle Sandbox join as the App (`app.ts`); without it the runtime posts the idle drain
      // to the retired Core writer.
      idleSandbox: {
        writeIdleHarnessDrain: owner.writeIdleHarnessDrain,
        releaseStorage: owner.releaseIdleSandboxStorage,
      },
      releaseTerminalScopes: owner.releaseTerminalScopes,
      writeStorageAttachment: owner.writeStorageAttachment,
      commitCloseout: owner.classifyRecovery,
    },
  });
  const executionBackend = runtime.turnExecutor.executionBackend;
  if (!executionBackend) throw new Error('Native admission fixture requires its actual backend.');
  const release = executionBackend.release.bind(executionBackend);
  const executor = Object.assign(runtime.turnExecutor, {
    completion,
    launched,
    finished: { promise: observedExecution.promise.catch(() => undefined) },
    checkpointAtLaunch: null as ReturnType<typeof getWorkerCheckpoint>,
    execution: observedExecution.promise,
    failCloseout: false,
    nativeLineage: null as Lineage | null,
    releaseResults: [] as Awaited<ReturnType<typeof release>>[],
    launches: 0,
    capabilityToken: '',
    inputs: [] as string[],
  });
  const releaseSpy = vi.spyOn(executionBackend, 'release').mockImplementation(async (...args) => {
    const result = await release(...args);
    executor.releaseResults.push(result);
    if (executor.failCloseout && result.state === 'released' && result.fenceRef)
      throw new Error('Controlled release response loss.');
    return result;
  });
  const start = executor.startTurn.bind(executor);
  const startObservation = vi
    .spyOn(executor, 'startTurn')
    .mockImplementation(async (ownerStore, turnId, input, context) => {
      if (stopped || peerFailure) throw peerFailure ?? new Error('Native peer is stopped.');
      const turn = executionFor(turnId);
      const previous = turn.context?.attemptId;
      const refused =
        turn.settled &&
        !turn.lineage &&
        previous &&
        context?.attemptId &&
        previous !== context.attemptId &&
        attempts.isSchedulerExecutionBusyRefusal(
          attempts.requireSchedulerExecutionAttempt(coreDb, previous)
        );
      if (turn.started && !refused)
        throw new Error('Native peer already observed this Turn execution.');
      Object.assign(turn, { ownerStore, input, context, started: true, settled: false });
      executor.launches += 1;
      executor.inputs.push(input);
      const execution = start(ownerStore, turnId, input, context).finally(() => {
        turn.settled = true;
      });
      void execution.catch((error: unknown) => {
        if (error instanceof WorkerGovernanceCapacityUnavailableError && !turn.lineage) return;
        turn.observed.resolve(joined);
        turn.launched.reject(error);
        turn.completion.resolve();
      });
      const joined = execution.finally(async () => {
        await turn.delivery;
        await turn.interrupt;
        if (turn.failure) throw turn.failure;
      });
      turn.execution = joined;
      await joined;
    });
  /** Retains the first peer fault and requests the existing interrupt owner after accepted launch. */
  const failTurn = (turn: ReturnType<typeof executionFor>, error: unknown) => {
    turn.failure ??= error;
    turn.launched.reject(turn.failure);
    if (!stopped && !turn.settled && turn.acceptedStart && turn.lineage && !readFinal(turn.lineage))
      turn.interrupt ??= executor
        .interruptTurn(turn.ownerStore!, turn.lineage.turnId)
        .catch(() => undefined);
  };
  // Owner ACKs only wake the peer; native dispatch still selects and validates every command.
  let available = Promise.withResolvers<void>();
  // Snapshot the callable, not a mutable spy object left by an overlapping peer.
  const queueOwner = harnessOwner.queueNanoHostHarnessOperation;
  const resultOwner = harnessOwner.acknowledgeNanoHostHarnessResult;
  const queueOperation: typeof queueOwner | undefined = vi.isMockFunction(queueOwner)
    ? queueOwner.getMockImplementation()
    : queueOwner;
  const acknowledgeResult: typeof resultOwner | undefined = vi.isMockFunction(resultOwner)
    ? resultOwner.getMockImplementation()
    : resultOwner;
  if (!queueOperation || !acknowledgeResult)
    throw new Error('Native peer observation requires the real owner pass-through.');
  const observeQueue = async (
    ...args: Parameters<typeof harnessOwner.queueNanoHostHarnessOperation>
  ) => {
    if (!stopped && args[0] === coreDb && args[1].operation === 'turn.interrupt')
      await options.beforeStaleInterruptPoll?.();
    const sequence = await queueOperation(...args);
    if (!stopped && args[0] === coreDb) available.resolve();
    return sequence;
  };
  const observeConsumption = async (
    ...args: Parameters<typeof harnessOwner.acknowledgeNanoHostHarnessResult>
  ) => {
    const result = await acknowledgeResult(...args);
    if (!stopped && args[0] === coreDb) available.resolve();
    return result;
  };
  const queueObservation = vi
    .spyOn(harnessOwner, 'queueNanoHostHarnessOperation')
    .mockImplementation(observeQueue);
  const consumptionObservation = vi
    .spyOn(harnessOwner, 'acknowledgeNanoHostHarnessResult')
    .mockImplementation(observeConsumption);
  let wakeObservationsRestored = false;
  const restoreWakeObservations = () => {
    if (wakeObservationsRestored) return;
    wakeObservationsRestored = true;
    // A late predecessor must not uninstall a successor's wake observations.
    if (queueObservation.getMockImplementation() === observeQueue) queueObservation.mockRestore();
    if (consumptionObservation.getMockImplementation() === observeConsumption)
      consumptionObservation.mockRestore();
  };
  // Subscribe before the first drain, including eligible work committed by an earlier controller.
  available.resolve();
  const peer = (async () => {
    while (!stopped) {
      await available.promise;
      // A publication during this drain must remain latched for the next one.
      available = Promise.withResolvers<void>();
      for (const integrationRef of outside.integrationBindingRef
        ? [outside.integrationBindingRef]
        : []) {
        while (!stopped) {
          const command = await harnessWriter.dispatch({
            sandboxIntegrationBindingRef: integrationRef,
          });
          if (!command) break;
          let commandSettled = false;
          let turn: ReturnType<typeof executionFor> | undefined;
          try {
            const wire = await runtime.acceptNanoHostHarnessCommand(command);
            if (!wire) {
              commandSettled = true;
              continue;
            }
            const agentSessionId = command.body.agentSessionId;
            if (typeof agentSessionId !== 'string')
              throw new Error('Native command lacks Session.');
            if (options.actualWorker) {
              turn = executions.get(String(command.body.turnId));
              const result = await options.actualWorker.handle(wire, integrationRef);
              const completedAt = new Date().toISOString();
              const settlement = await harnessWriter.settle({
                result,
                sandboxIntegrationBindingRef: integrationRef,
                timestamp: completedAt,
              });
              commandSettled = true;
              await runtime.acceptNanoHostHarnessResult(
                result,
                settlement === 'settled'
                  ? { disposition: 'settled', completedAt }
                  : { disposition: 'replayed' }
              );
              if (command.operation === 'turn.start' && result.disposition === 'succeeded') {
                if (!turn?.started || !turn.ownerStore || turn.acceptedStart)
                  throw new Error('Actual Worker start lacks its unique entered Core execution.');
                const product = turn.ownerStore.getTurnById(String(command.body.turnId));
                turn.lineage = {
                  agentSessionId,
                  packageSnapshotId: String(command.body.packageSnapshotId),
                  requestId: turn.context?.requestId ?? null,
                  workspaceId: workspaceIdForOwner(product.owner),
                  threadId: product.threadId,
                  turnId: product.id,
                };
                turn.acceptedStart = true;
                executor.nativeLineage = turn.lineage;
                executor.capabilityToken = String(wire.body.capabilityToken);
                if (typeof wire.body.workerControlToken === 'string')
                  turn.workerControlToken = wire.body.workerControlToken;
                turn.observed.resolve(turn.execution!);
                turn.launched.resolve();
              }
              // Actual Worker control publishes its terminal. Do not synthesize
              // ready handles, success, final status, receipts or transcripts.
              continue;
            }
            let harness = bindings.get(command.harnessInstanceId);
            if (!harness) {
              harness = new Map();
              bindings.set(command.harnessInstanceId, harness);
            }
            let binding = harness.get(agentSessionId);
            if (!binding && command.operation === 'session.open') {
              binding = { state: 'new', turnId: null };
              harness.set(agentSessionId, binding);
            }
            if (!binding) throw new Error('Native command lacks its opened Session.');
            turn = executions.get(String(command.body.turnId ?? binding.turnId));
            const ready = { nativeHandleState: 'ready', nativeHandleDigest: 'a'.repeat(64) };
            // Stock fresh Codex starts without a thread or rollout until the first Turn's supply bind:
            // packages/worker-shim/src/adapters/codex.ts:466-467,654-677,758-815,1313-1346;
            // session.open (packages/worker-shim/src/harness.ts:493-516,906-933) and the first
            // turn.start (packages/worker-shim/src/harness.ts:763-767) report pending with a null digest.
            const pending = { nativeHandleState: 'pending', nativeHandleDigest: null };
            const openHandle = options.freshCodexStart ? pending : ready;
            const startHandle =
              options.freshCodexStart && binding.state === 'open' ? pending : ready;
            const operations: Record<string, [string[], string, Record<string, unknown>]> = {
              'session.open': [
                ['new'],
                'open',
                {
                  state: 'open',
                  maxActiveTurns: command.body.maxActiveTurns,
                  ...openHandle,
                  ...(options.workspaceGitBaseline
                    ? { workspaceGitBaseline: options.workspaceGitBaseline }
                    : {}),
                },
              ],
              'turn.start': [
                ['open', 'completed'],
                'running',
                { state: 'started', ...startHandle },
              ],
              'turn.steer': [
                ['running'],
                'running',
                {
                  state: 'accepted',
                  turnId: command.body.turnId,
                  inputItemId: command.body.inputItemId,
                  inputDigest: command.body.inputDigest,
                },
              ],
              'session.inspect': [
                ['open', 'completed'],
                binding.state,
                {
                  // Stock reply: packages/worker-shim/src/harness.ts:540-560,906-933;
                  // Codex guard: packages/worker-shim/src/adapters/codex.ts:620-632,654-677
                  // (ready requires a live running child; exited child reports absent/unknown/null).
                  state: options.requireTerminalSessionClose?.() ? 'failed' : 'open',
                  childState: options.terminalInspectChildState ?? 'absent',
                  cleanupState: 'clean',
                  ...(options.terminalInspectHandleState === 'unknown'
                    ? { nativeHandleState: 'unknown', nativeHandleDigest: null }
                    : ready),
                },
              ],
              'session.close': [
                ['open', 'completed'],
                'closed',
                { state: 'closed', privateState: 'absent', childState: 'absent' },
              ],
              'turn.interrupt': [['running'], 'running', { state: 'interrupted' }],
            };
            const [required, next, body] = operations[command.operation] ?? [];
            if (!body || !required!.includes(binding.state))
              throw new Error(`Native peer state does not admit ${command.operation}.`);
            if (command.operation === 'turn.steer') {
              if (
                !turn?.lineage ||
                binding.turnId !== command.body.turnId ||
                typeof wire.body.input !== 'string' ||
                createHash('sha256').update(wire.body.input).digest('hex') !==
                  command.body.inputDigest
              )
                throw new Error('Native steer lacks exact active work and original text.');
              steerCalls.push(wire);
            }
            if (command.operation === 'turn.start') {
              const turnId = command.body.turnId;
              if (turn?.acceptedStart || transcripts.has(String(turnId)))
                throw new Error('Native peer refuses Turn replay.');
              if (typeof turnId !== 'string' || !turn?.started || !turn.ownerStore)
                throw new Error('Native command lacks its actual Turn execution.');
              const product = turn.ownerStore.getTurnById(turnId);
              const nativeLineage: Lineage = {
                agentSessionId,
                packageSnapshotId: String(command.body.packageSnapshotId),
                requestId: turn.context?.requestId ?? null,
                workspaceId: workspaceIdForOwner(product.owner),
                threadId: product.threadId,
                turnId,
              };
              turn.lineage = nativeLineage;
              binding.turnId = turnId;
              const db = openWorkspaceDb(coreDb.dataRoot, nativeLineage.workspaceId);
              try {
                const checkpoint = getWorkerCheckpoint(
                  db,
                  db.workspaceId,
                  product.threadId,
                  turnId
                );
                executor.checkpointAtLaunch = checkpoint;
                const ref = journalRefs.get(turnId);
                if (!ref) throw new Error('Native launch lacks its acknowledged journal.');
                const reader = createExecutionStepJournalReader(db, ref.owner);
                const root = await reader.readExecution(ref);
                if (stopped) return;
                expect(root).toMatchObject({ phase: 'open', workId: turnId });
                const open = await Promise.all(
                  root.openSteps.map((step) => reader.readInvocation(step))
                );
                if (stopped) return;
                const ended = await reader.readEndedSteps(ref);
                if (stopped) return;
                expect([...open, ...ended].map((step) => step.control.kind)).toEqual(
                  expect.arrayContaining(['materialize', 'terminal-publication', 'release'])
                );
              } finally {
                db.sqlite.close();
              }
              const original = turn;
              const originalBinding = binding;
              original.reportFinal = async (interrupted) => {
                if (stopped || original.settled || !original.acceptedStart || original.reported)
                  return;
                original.reported = true;
                const status = interrupted
                  ? 'interrupted'
                  : peerFaults.failedFinal
                    ? 'failed'
                    : 'completed';
                const stopReason = interrupted
                  ? 'aborted'
                  : peerFaults.failedFinal
                    ? 'error'
                    : 'completed';
                const data = { status, stopReason, evidenceManifestDigests: {} } as const;
                const sequence = original.events.length + 1;
                original.events.push(terminalEvent({ lineage: nativeLineage, sequence, data }));
                const post = () =>
                  workerControlGateway.recordFinalStatus({
                    authorization: `Bearer ${wire.body.workerControlToken}`,
                    tokenFamily: 'worker-control',
                    lineage: nativeLineage,
                    sequence,
                    ...data,
                  });
                const reply = options.retryAmbiguousFinal
                  ? await post().catch(() => post())
                  : await post();
                expect(reply.accepted).toBe(true);
                originalBinding.state = 'completed';
              };
              original.delivery = original.completion.promise
                .then(() => original.reportFinal!(false))
                .catch((error: unknown) => failTurn(original, error));
            }
            const refusal =
              command.operation === 'turn.interrupt'
                ? options.interruptRefusal
                  ? await options.interruptRefusal(wire)
                  : options.beforeStaleInterruptPoll && 'stale'
                : command.operation === 'session.close'
                  ? peerFaults.closeRefusal
                  : undefined;
            if (!refusal) binding.state = next!;
            const result = {
              schemaVersion: 2 as const,
              harnessInstanceId: command.harnessInstanceId,
              operationId: command.operationId,
              sequence: command.sequence,
              disposition: refusal ? ('refused' as const) : ('succeeded' as const),
              body: refusal ? { reasonCode: refusal } : body,
            };
            const completedAt = new Date().toISOString();
            const settlement = await harnessWriter.settle({
              result,
              sandboxIntegrationBindingRef: integrationRef,
              timestamp: completedAt,
            });
            commandSettled = true;
            await runtime.acceptNanoHostHarnessResult(
              result,
              settlement === 'settled'
                ? { disposition: 'settled', completedAt }
                : { disposition: 'replayed' }
            );
            if (command.operation === 'turn.start') {
              turn!.acceptedStart = true;
              // Export history retains peer data, without the stopped controller's gates or callbacks.
              transcripts.set(turn!.lineage!.turnId, {
                input: turn!.input,
                events: turn!.events,
                lineage: turn!.lineage!,
              });
              turn!.observed.resolve(turn!.execution!);
              executor.nativeLineage = turn!.lineage!;
              executor.capabilityToken = String(wire.body.capabilityToken);
              if (turn && typeof wire.body.workerControlToken === 'string')
                turn.workerControlToken = wire.body.workerControlToken;
              turn!.launched.resolve();
            } else if (command.operation === 'turn.interrupt') {
              if (!turn?.lineage) throw new Error('Native interrupt lacks its original execution.');
              // Interrupt uses the original launch credential and lineage, never a new final identity.
              await turn.reportFinal!(true);
              turn.completion.resolve();
            }
          } catch (error) {
            if (stopped) return;
            if (turn) failTurn(turn, error);
            if (!commandSettled) {
              await harnessWriter.settle({
                sandboxIntegrationBindingRef: integrationRef,
                result: {
                  schemaVersion: 2,
                  harnessInstanceId: command.harnessInstanceId,
                  operationId: command.operationId,
                  sequence: command.sequence,
                  disposition: 'unknown',
                  body: { reasonCode: 'outcome_unknown' },
                },
                timestamp: new Date().toISOString(),
              });
              runtime.failNanoHostHarnessDelivery(command, error);
            }
          }
        }
      }
    }
  })();
  void peer.catch((error: unknown) => {
    peerFailure ??= error;
    stopped = true;
    restoreWakeObservations();
    for (const turn of executions.values()) {
      turn.failure ??= peerFailure;
      turn.launched.reject(peerFailure);
      turn.completion.resolve();
    }
  });
  return {
    outside,
    steerCalls,
    executor,
    effects: effects as readonly NanoHostSessionEffectRequest[],
    fileAdmission,
    peerFaults,
    workerControlGateway,
    runtime,
    sessionDispatch,
    waitForStartup: startup.waitFor,
    executionFor(turnId: string) {
      const turn = executionFor(turnId);
      return {
        completion: turn.completion,
        launched: turn.launched,
        execution: turn.observed.promise,
        reportFinal: turn.reportFinal,
        workerControlToken: turn.workerControlToken,
        launchContext: turn.context,
      };
    },
    /**
     * Joins real native admission after the caller publishes its pending Turn and receipt.
     * @param entry Actual scheduler entry already published through the canonical Store owner.
     * @param input Exact attempt, expected Session and offered Session identity.
     * @returns Acknowledged attempt/package, actual work and explicit completion/cleanup joins.
     */
    async admitTurn(
      entry: ReturnType<typeof createSchedulerAdmissionEntry>,
      input: { attemptId: string; agentSessionId: string; candidateAgentSessionId: string }
    ) {
      if (restoration) throw new Error('Native peer is stopping.');
      const configuration = options.readRuntimeConfig?.();
      if (!configuration) throw new Error('Native admission requires its runtime configuration.');
      const { workspaceId, threadId, turnId } = entry;
      const turn = executionFor(turnId);
      const dispatch = runSchedulerDispatchLoop({
        coreDb,
        store,
        turnExecutor: executor,
        executionBackend,
        agentManifests: configuration.agentManifests,
        gatewayConfig: configuration.gatewayConfig,
        providerRegistry: configuration.providerRegistry,
        workspaceConfigs: configuration.workspaceConfigs,
        workspaceMcpServerCatalogs: configuration.workspaceMcpServerCatalogs,
        maxDispatches: 1,
        createAttemptId: () => input.attemptId,
        createAgentSessionId: () => input.candidateAgentSessionId,
      });
      const join = async () => {
        await dispatch.catch(() => undefined);
        // Native acceptance owns observed; a refused call still owns its invocation join.
        await turn.execution?.catch(() => undefined);
      };
      const cleanup = async () => {
        turn.completion.resolve();
        await join();
      };
      // Teardown owns in-flight dispatch work even if the case stops before receiving its launch handle,
      // without waiting on a launched Turn execution that a case leaves unsettled on purpose.
      const admissionSettled = Promise.withResolvers<void>();
      const tracked = Promise.all([dispatch.catch(() => undefined), admissionSettled.promise]).then(
        () => {
          pendingAdmissions.delete(tracked);
        }
      );
      pendingAdmissions.set(tracked, (reason) => {
        turn.launched.reject(reason);
        turn.completion.resolve();
      });
      try {
        await Promise.race([
          turn.launched.promise,
          dispatch.then((result) => {
            if (!result.startedTurns.length)
              throw new Error('Native admission returned without its Turn.');
            return turn.launched.promise;
          }),
        ]);
        const attempt = await vi.waitFor(() => {
          const current = attempts.requireSchedulerExecutionAttempt(coreDb, input.attemptId);
          expect(current).toMatchObject({
            workspaceId,
            threadId,
            turnId,
            agentSessionId: input.agentSessionId,
            phase: 'open',
            disposition: 'accepted',
          });
          return current;
        });
        const db = openWorkspaceDb(coreDb.dataRoot, workspaceId);
        try {
          return {
            attempt,
            pkg: requireAgentEnvironmentPackageSnapshot(db, workspaceId, attempt.inputRef!)
              .snapshot,
            execution: turn.observed.promise,
            async complete() {
              turn.completion.resolve();
              await turn.observed.promise;
              return await dispatch;
            },
            cleanup,
          };
        } finally {
          db.sqlite.close();
        }
      } catch (error) {
        await cleanup();
        throw error;
      } finally {
        admissionSettled.resolve();
      }
    },
    /** Closes admission, drains entered dispatches, releases owned gates, and joins the peer before writer shutdown. */
    restore() {
      restoration ??= (async () => {
        const reason = new Error('Native peer is stopping.');
        if (pendingAdmissions.size) {
          for (const release of pendingAdmissions.values()) release(reason);
          // The peer still serves commands needed to finish already-entered dispatches.
          await Promise.all(pendingAdmissions.keys());
        }
        stopped = true;
        for (const turn of executions.values()) {
          turn.launched.reject(reason);
          turn.completion.resolve();
        }
        available.resolve();
        restoreWakeObservations();
        startObservation.mockRestore();
        releaseSpy.mockRestore();
        journalObservation.mockRestore();
        startup.restore();
        await peer;
      })();
      return restoration;
    },
  };
}

/** Models only external Volume inspection from actual Create and successful Delete effects. */
export function modelNativeTaskVolumeInspection(
  dispatch: NanoHostSessionDispatch,
  connectionGeneration: number
): NanoHostSessionDispatch['effect'] {
  const volumes = new Map<
    string,
    {
      attachment: { generation: number; sandboxId: string } | null;
      generation: number;
      scopeDigest: string;
      layoutDigest: string;
      targets: readonly object[];
    }
  >();
  const effect = dispatch.effect.bind(dispatch);
  return async (requestOrConnection: object, carried?: NanoHostSessionEffectRequest) => {
    const request = carried ?? (requestOrConnection as NanoHostSessionEffectRequest);
    if (request.kind === 'storage.inspect') {
      const storageRef = String(request.input.storageRef);
      const volume = volumes.get(storageRef);
      if (
        !volume ||
        volume.generation !== request.input.attachmentGeneration ||
        !request.consumeResult
      )
        throw new Error('Host inspection does not name a modeled Create generation.');
      const beforeWrite = await request.beforeDelivery?.();
      const prove =
        typeof beforeWrite === 'function'
          ? beforeWrite
          : beforeWrite?.kind === 'valid'
            ? beforeWrite.value
            : undefined;
      if (prove?.()?.kind !== 'valid') throw new Error('Host inspection allowance changed.');
      const { generation: _, ...retained } = volume;
      const result = {
        ...retained,
        storageRef,
        state: retained.attachment ? 'attached' : 'available',
      };
      await request.consumeResult(result, {
        connectionGeneration,
      });
      return result;
    }
    const reply = await (carried ? effect(requestOrConnection, carried) : effect(request));
    if (request.kind === 'sandbox.create') {
      const { sandboxId, storage } = reply as {
        sandboxId: string;
        storage: {
          storageRef: string;
          attachmentGeneration: number;
          scopeDigest: string;
          layoutDigest: string;
          targets: readonly object[];
        };
      };
      volumes.set(storage.storageRef, {
        generation: storage.attachmentGeneration,
        scopeDigest: storage.scopeDigest,
        layoutDigest: storage.layoutDigest,
        targets: storage.targets,
        attachment: { generation: storage.attachmentGeneration, sandboxId },
      });
    } else if (request.kind === 'sandbox.delete') {
      for (const volume of volumes.values())
        if (volume.attachment?.sandboxId === request.input.sandboxId) volume.attachment = null;
    }
    return reply;
  };
}

/**
 * Observes the original executor's startup delivery acknowledgement without submitting another write.
 * @param store Store used by the real executor; install before starting its Turns.
 * @returns Exact per-Turn acknowledgement joins and the pass-through observer cleanup.
 */
export function observeNativeTaskStartup(store: FsStore) {
  const acknowledgements = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const acknowledgement = (turnId: string) => {
    let gate = acknowledgements.get(turnId);
    if (!gate) {
      gate = Promise.withResolvers<void>();
      void gate.promise.catch(() => undefined);
      acknowledgements.set(turnId, gate);
    }
    return gate;
  };
  const apply = store.applyPendingRequestCommand.bind(store);
  const observation = vi
    .spyOn(store, 'applyPendingRequestCommand')
    .mockImplementation((...args) => {
      const result = apply(...args);
      if (args[1].action === 'delivery-prove') {
        const gate = acknowledgement(args[1].turnId);
        void result.then(() => gate.resolve(), gate.reject);
      }
      return result;
    });
  return {
    waitFor: (turnId: string) => acknowledgement(turnId).promise,
    restore: () => observation.mockRestore(),
  };
}

/** Publishes the original human-input command and Turn before fixture admission or AEP creation. This is Core creation evidence, not physical Worker execution proof. */
export async function createNativeCommandTurn(
  store: FsStore,
  source: { readonly requestId: string; readonly agentId: string },
  ...args: Parameters<FsStore['createTurn']>
) {
  const [workspaceId, threadId, input, actor, configVersion, options] = args;
  const triggerActor = ActorRefSchema.parse(actor);
  if (triggerActor.kind !== 'user')
    throw new Error('This fixture owner publishes human input only.');
  const { requestId, agentId } = source;
  const turnId = deriveEntityId('tu', [
    JSON.stringify(triggerActor),
    workspaceId,
    threadId,
    requestId,
    null,
  ]);
  if (options?.turnId && options.turnId !== turnId)
    throw new Error('The fixture Turn must retain its original native command identity.');
  if (options?.commandReceipt)
    throw new Error('The original command owner must create the fixture receipt.');
  const scope = { actorId: triggerActor.id, workspaceId, threadId };
  const turn = await runIdempotentCommand({
    store,
    inflightCommands: new WeakMap(),
    command: 'turn.start',
    requestId,
    scope,
    input: { workspaceId, threadId, requestId, input },
    responseKind: 'turn',
    replay: (record) => store.getTurn(workspaceId, threadId, record.response.id),
    responseId: (created) => created.id,
    execute: (commandReceipt) =>
      store.createTurn(workspaceId, threadId, input, triggerActor, configVersion, {
        ...options,
        turnId,
        agentId,
        triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
        commandReceipt,
      }),
  });
  return { turn, requestId };
}
