import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AgentEnvironmentLlmSchema,
  AgentEnvironmentPackageSchema,
  digestOpenKitTree,
  OPENKIT_TREE_DIGEST_FORMAT,
} from '@openkit/config-schema';
import { isRecord, type ReasoningEffort, ReasoningEffortSchema } from '@openkit/protocol';
import {
  CaptureCoverageBindingSchema,
  canonicalNativeEnvironment,
  GitFailureExplanationSchema,
  type HarnessSkillSupplyRefusal,
  HarnessSkillSupplyRefusalSchema,
  NativeEnvironmentRecordSchema,
  WorkerCanonicalTerminalEventDataSchema,
  type WorkerLineage,
  type WorkerStartupFailure,
  workerSessionInputPaths,
  workerTurnCapturePaths,
} from '@openkit/worker-protocol';
import { selectActionClient } from './action-client.js';
import type {
  WorkerAdapterLlmRoute,
  WorkerAdapterResult,
  WorkerAdapterRuntimeProvenance,
  WorkerNativeEvidence,
  WorkerResidentAdapter,
  WorkerResidentSession,
  WorkerResidentTurn,
} from './adapter-registry.js';
import {
  createWorkerControlClientWithClock,
  WorkerControlClient,
  WorkerControlError,
  type WorkerControlFetch,
  workerHeartbeatFailureDetail,
  workerHeartbeatTick,
} from './control-client.js';
import { credentialHelperDeclarations } from './credential-helper-binding.js';
import {
  containsExactCredentialValue,
  type SandboxIntegrationClient,
} from './integration-client.js';
import {
  createLifecycleDeadline,
  LIFECYCLE_DEFAULTS,
  LifecycleDeadline,
  SYSTEM_WORKER_CLOCK,
  type WorkerClock,
} from './lifecycle-deadline.js';
import {
  cleanupOwnedDirectory,
  createOwnedDirectory,
  type OwnedDirectory,
} from './process-supervisor.js';
import { RuntimeCaptureStoppedError } from './runtime-capture.js';
import { type WorkerTerminalOutcomeInput, WorkerTranscriptWriter } from './transcript.js';
import { TurnTimeline } from './turn-timeline.js';
import {
  initializeEmptyWorkspaceSlot,
  materializeWorkspaceGitInputs,
  type WorkspaceGitInput,
} from './workspace-git.js';

const WORKER_MCP_CAPABILITY_ROUTES = [
  'mcp.list-servers',
  'mcp.list-tools',
  'mcp.call-tool',
] as const;

/** Safe image environment of the Harness process. */
export type WorkerShimEnvironment = Readonly<Record<string, string | undefined>>;

/** The three upstream route tokens delivered by one `turn.start`. */
export interface ResidentTurnRouteTokens {
  /** Upstream capability route token. */
  readonly capabilityToken: string;
  /** Worker-control token used only by the Harness's own control client. */
  readonly controlToken: string;
  /** Upstream inference route token. */
  readonly inferenceToken: string;
}

/** Inputs for one Turn on a resident AgentSession binding. */
export interface ResidentTurnOptions {
  /** Adapter fixed by the owning Harness. */
  readonly adapterId: string;
  /** Processing evidence reader selected by the owning Harness. */
  readonly createInputConsumptionObserver?: WorkerResidentAdapter['createInputConsumptionObserver'];
  /** Original execution attempt carried by the authenticated Harness start. */
  readonly leaseId?: string;
  /** Session-static native holder selected from the original admitted current version 1 package. */
  readonly hostManagedLogin?: boolean;
  /** Exact session credential values excluded from diagnostics, output, and publication. */
  readonly credentialValues: readonly string[];
  /** Session-owned confidentiality list; not a source for serving credentials. */
  readonly registerCredentialValues?: (values: readonly string[]) => void;
  /** Harness environment, checked only for retired overrides. */
  readonly environment: WorkerShimEnvironment;
  /** Test seam replacing the Integration worker-control fetch. */
  readonly fetch?: WorkerControlFetch | undefined;
  /** Harness-lifetime Sandbox Integration client. */
  readonly integration: SandboxIntegrationClient;
  /** Lineage of the admitted `turn.start`; the request id comes from the AEP. */
  readonly lineage: Omit<WorkerLineage, 'requestId'>;
  /** Receives the resident handle for settlement and cleanup after routes are bound. */
  readonly onStarted: (turn: WorkerResidentTurn) => void;
  /** Receives closed pre-start failure metadata without changing the original rejection. */
  readonly onStartupFailure?: ((failure: WorkerStartupFailure) => void) | undefined;
  /** Called after the native Turn settled, the loopback drained, and output was published. */
  readonly onTurnBarrier?: (() => void) | undefined;
  /** Runs bounded disposable input cleanup before terminal status publication when native stop is proved. */
  readonly beforeFinalStatus?: (() => Promise<void>) | undefined;
  /** Marks the exact transition into final-status publication after local input cleanup has settled. */
  readonly onFinalStatusStarting?: (() => void) | undefined;
  /** Checks the exact materialized input and current Shim admission at the adapter boundary. */
  readonly beforeNativeInput?: ((input: string) => void) | undefined;
  /** Receives the verified first native reply from the original adapter call. */
  readonly onInputAccepted?: (() => void) | undefined;
  /** Observes the actual first native call for a desired interruption. */
  readonly onNativeInterrupt?: (() => void) | undefined;
  /** Observes only this handle's settlement. A rejection supplies no cancellation proof. */
  readonly onNativeSettlement?: ((result: WorkerAdapterResult | undefined) => void) | undefined;
  /** Owner-materialized AEP path of this Turn. */
  readonly packagePath: string;
  /** Resident binding that runs the Turn on its retained conversation. */
  readonly resident: WorkerResidentSession;
  /** Names of the session-static runtime environment delivered with `session.open`. */
  readonly runtimeEnvironmentNames: ReadonlySet<string>;
  /** Public projection fixed at session.open; null means no environment-aware delivery. */
  readonly nativeEnvironment: Readonly<Record<string, string>> | null;
  /** Fixed Turn output root exported through the file-effect slots. */
  readonly sessionDir: string;
  /** Private `turn.interrupt` cancellation for this Turn. */
  readonly signal: AbortSignal;
  /** Route tokens of this Turn. */
  readonly tokens: ResidentTurnRouteTokens;
  /** Turn-private native output directory, removed after collection. */
  readonly turnDirectory: string;
  /** Optional control-plane clock for deterministic scheduling tests. */
  readonly clock?: WorkerClock | undefined;
}

/**
 * Rejection of a Turn whose native work could not be proved stopped: the runtime's interrupt
 * rejected or did not settle in time. The binding must keep its capacity until wider cleanup.
 */
class NativeSettlementUnknownError extends Error {
  /** Creates the rejection, keeping the failure that required the stop as its cause. */
  public constructor(cause: unknown) {
    super('Resident native Turn settlement could not be proved.', { cause });
    this.name = 'NativeSettlementUnknownError';
  }
}

/** Route cleanup failed. Keep the deciding Turn error and the cleanup failure separately. */
export class TurnRouteCleanupError extends Error {
  public constructor(
    cause: unknown,
    public readonly cleanupError: unknown
  ) {
    super('Turn route cleanup could not be proved.', { cause });
    this.name = 'TurnRouteCleanupError';
  }
}

/**
 * Whether a rejected resident Turn left native work that could still be running.
 *
 * @param error Rejection of {@link runResidentTurn}.
 * @returns True when the native stop could not be proved.
 */
export function isNativeSettlementUnknown(error: unknown): boolean {
  const failure = error instanceof TurnRouteCleanupError ? error.cause : error;
  return failure instanceof NativeSettlementUnknownError;
}

/**
 * Requests native interruption and reports whether it was proved within the bound.
 *
 * @param turn Started resident Turn.
 * @returns True once `interrupt()` resolved, which by contract means the Turn settled.
 */
async function stopNativeTurn(turn: WorkerResidentTurn): Promise<boolean> {
  const deadline = new LifecycleDeadline(
    LIFECYCLE_DEFAULTS.nativeStopMs,
    LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      turn.interrupt(deadline).then(
        () => true,
        () => false
      ),
      new Promise<boolean>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), deadline.remainingMs());
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Worker-local outcome of one resident Turn. */
export interface ResidentTurnResult {
  /** Adapter-owned observations, never inferred from normalized status or host liveness. */
  readonly nativeEvidence?: WorkerNativeEvidence;
  /** Normalized worker terminal status. */
  readonly status: 'completed' | 'blocked' | 'failed' | 'interrupted';
}

interface TurnProgress {
  stage: WorkerStartupFailure['stage'] | null;
  routeCleanupFailure?: { error: unknown };
}

/**
 * Runs one admitted Turn on a resident binding: validates the AEP, materializes supply and workspace inputs, binds routes, proves worker-control readiness, starts native work on the retained conversation, drains the loopback after settlement, publishes output, and reports final status. One lease-heartbeat schedule remains independent of transcript delivery until the terminal handoff or authority loss. Setup and execution rejections retain their bounded, redacted explanation in final-status diagnostics while closed startup metadata stays value-free. The binding stays open.
 *
 * @param options Turn inputs.
 * @returns The worker-local terminal status.
 */
export async function runResidentTurn(options: ResidentTurnOptions): Promise<ResidentTurnResult> {
  const progress: TurnProgress = { stage: 'package_validation' };
  let result: ResidentTurnResult;
  try {
    result = await runResidentTurnImplementation(options, progress, new TurnTimeline());
  } catch (error) {
    if (progress.stage) {
      options.onStartupFailure?.(describeWorkerStartupFailure(progress.stage, error));
    }
    if (progress.routeCleanupFailure)
      throw new TurnRouteCleanupError(error, progress.routeCleanupFailure.error);
    throw error;
  }
  if (progress.routeCleanupFailure)
    throw new TurnRouteCleanupError(undefined, progress.routeCleanupFailure.error);
  return result;
}

/** Runs one Turn while identifying the last pre-start dependency entered. */
async function runResidentTurnImplementation(
  options: ResidentTurnOptions,
  progress: TurnProgress,
  timeline: TurnTimeline
): Promise<ResidentTurnResult> {
  const packageManifest = await readWorkerShimPackage(options.packagePath);
  if (
    options.beforeNativeInput &&
    (packageManifest.snapshotId !== options.lineage.packageSnapshotId ||
      packageManifest.scope?.launchId !== options.lineage.launchId ||
      packageManifest.scope?.threadId !== options.lineage.threadId ||
      packageManifest.scope?.turnId !== options.lineage.turnId ||
      packageManifest.scope?.workspaceId !== options.lineage.workspaceId)
  )
    throw new Error('Worker input package disagrees with the admitted Turn.');
  if (isNativeLoginPackage(packageManifest) !== (options.hostManagedLogin ?? false))
    throw new Error('Worker Login holder disagrees with the current package.');

  if (packageManifest.control?.mode !== 'sandbox-integration') {
    throw new Error('Worker shim requires control.mode to be sandbox-integration.');
  }
  validateSandboxIntegrationBindings(packageManifest.control.bindings);
  rejectRetiredWorkerOverrides(packageManifest, options.environment);
  validateWorkerShimCommand(packageManifest);
  if (resolveWorkerAdapterId(packageManifest) !== options.adapterId) {
    throw new Error('Worker package adapter does not match its owning Harness.');
  }
  const { llmRoute, allowedLlmRoutes, reasoningEffort } = resolveWorkerLlmRoutes(packageManifest);
  const mcpServerIds = resolveWorkerMcpServerIds(packageManifest);
  const skillSupply = resolveSkillSupply(packageManifest.supply?.skills);
  const turnInput = resolveWorkerTurnInput(packageManifest);
  const cwd = resolveWorkerWorkingDirectory(packageManifest);
  const captureCoverageResult = CaptureCoverageBindingSchema.safeParse(
    packageManifest.observability?.captureCoverage
  );
  if (!captureCoverageResult.success) {
    throw new Error('Worker observation capture requires the exact admitted coverage binding.');
  }
  const captureCoverage = captureCoverageResult.data;
  requireSessionRuntimeEnvironment(packageManifest, options.runtimeEnvironmentNames);
  const nativeEnvironment = packageManifest.runtime?.environment;
  if (nativeEnvironment !== undefined) {
    const record = NativeEnvironmentRecordSchema.parse(nativeEnvironment);
    if (
      options.nativeEnvironment === null ||
      canonicalNativeEnvironment(record.values) !==
        canonicalNativeEnvironment(options.nativeEnvironment)
    )
      throw new Error('Session-static public native environment does not match the AEP.');
  } else if (options.nativeEnvironment !== null) {
    throw new Error('Session-static public native environment requires an environment-aware AEP.');
  }
  const provenanceDeclaration = parseRuntimeProvenanceDeclaration(
    packageManifest.control?.transcript?.runtimeProvenance,
    options.lineage,
    options.adapterId
  );
  const lineage: WorkerLineage = {
    ...options.lineage,
    requestId: resolveRequestId(packageManifest.scope?.requestId),
  };
  const credentialValues = [...options.credentialValues, ...Object.values(options.tokens)];
  const helperDeclarations = credentialHelperDeclarations(
    packageManifest.credentials?.declarations
  );
  const sessionCollector = options.registerCredentialValues;
  if (helperDeclarations.length > 0 && !sessionCollector)
    throw new Error('Credential comparison owner is unavailable.');

  await mkdir(options.sessionDir, { recursive: true });
  await writeFile(join(options.sessionDir, 'events.jsonl'), '', {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  await writeFile(join(options.sessionDir, 'items.jsonl'), '', {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  progress.stage = 'runtime_supply';
  await materializeRuntimeSupply(packageManifest);
  await prepareGeneratedOutputSlot(packageManifest, options.packagePath, options.lineage.launchId);

  let controlSession: WorkerControlClient | null = null;
  const controlAbortController = new AbortController();
  const heartbeatAbortController = new AbortController();
  const cancelledLiveOutput = new RuntimeCaptureStoppedError();
  const writer = new WorkerTranscriptWriter({
    recordLifecycleFact: timeline.record,
    appendEvent: async (record) => {
      if (!controlSession) {
        throw new Error('Worker live event append requires initialized direct control.');
      }
      const ack = await controlSession.appendEvent(record, controlAbortController.signal);
      if (!ack.accepted) writer.stopObservationDelivery();
    },
    lineage,
    sessionDir: options.sessionDir,
  });
  let heartbeat: Promise<void> | null = null;
  const heartbeatDelivery: WorkerHeartbeatDelivery = {
    requests: new Set(),
    failures: new Set(),
    signal: controlAbortController.signal,
  };
  /** Stops scheduling and joins entered heartbeat requests before final status revokes the lease. */
  const stopHeartbeats = async (): Promise<void> => {
    heartbeatAbortController.abort();
    const results = await Promise.allSettled([heartbeat, ...heartbeatDelivery.requests]);
    for (const reason of heartbeatDelivery.failures) results.push({ status: 'rejected', reason });
    let cancellationFailure: PromiseRejectedResult | undefined;
    for (const result of results)
      if (result.status === 'rejected' && result.reason !== cancelledLiveOutput) {
        // A closing refusal cannot hide lost authority from another entered request.
        if (!isCancellationDeliveryFailure(result.reason)) throw result.reason;
        cancellationFailure ??= result;
      }
    if (cancellationFailure) throw cancellationFailure.reason;
  };
  let terminalPublication: Promise<void> | null = null;
  let terminalOutcomeAttempted = false;
  // Keep settled native warnings if a later drain or publication step fails.
  let adapterDiagnostics: Record<string, string> = {};
  let workerControlReady = false;
  let residentTurn: WorkerResidentTurn | null = null;
  let nativeSettled = false;
  let settlementStopProved = true;
  let ownedTurnDirectory: OwnedDirectory | null = null;
  let interrupted = options.signal.aborted;
  /** Only this Turn's owned cancellation can retain final publication after an ordinary closing refusal. */
  const isCancellationDeliveryFailure = (error: unknown): boolean =>
    interrupted && (error === cancelledLiveOutput || isClosingControlRefusal(error));
  if (interrupted) timeline.record({ label: 'interrupt' });
  const interruptReason = new Error('Harness turn.interrupt');
  /** The one native stop of the started Turn; its result is shared by every stop request. */
  let nativeStop: Promise<boolean> | null = null;
  const stopStartedTurn = (turn: WorkerResidentTurn, requested = false): Promise<boolean> => {
    if (!nativeStop) {
      if (requested) options.onNativeInterrupt?.();
      nativeStop = stopNativeTurn(turn).then((proved) => {
        timeline.record({ label: 'native_stop', reason: proved ? 'proved' : 'unknown' });
        return proved;
      });
    }
    return nativeStop;
  };
  let failUnprovedStop!: (error: Error) => void;
  /** Rejects once a delivered interrupt could not be proved, so the Turn does not wait forever. */
  const unprovedStop = new Promise<never>((_resolve, reject) => {
    failUnprovedStop = reject;
  });
  unprovedStop.catch(() => undefined);
  /** Delivers private `turn.interrupt` to the started Turn, or stops readiness before start. */
  const onInterrupt = () => {
    if (!interrupted) timeline.record({ label: 'interrupt' });
    interrupted = true;
    if (workerControlReady) {
      writer.stopLiveEvents(cancelledLiveOutput);
      heartbeatAbortController.abort();
    }
    if (residentTurn) {
      if (options.onNativeSettlement && nativeSettled) return;
      void stopStartedTurn(residentTurn, true).then((stopped) => {
        if (!stopped) failUnprovedStop(new Error('Resident native interrupt was not proved.'));
      });
    } else if (!workerControlReady) {
      // Once ready, queued cancellation must preserve control delivery for terminal publication.
      controlAbortController.abort(interruptReason);
    }
  };
  options.signal.addEventListener('abort', onInterrupt, { once: true });

  try {
    ownedTurnDirectory = await createOwnedDirectory({ exactPath: options.turnDirectory });
    progress.stage = 'integration_ready';
    await options.integration.ready;
    const { createInputConsumptionObserver } = options;
    const inputObservers: NonNullable<
      ReturnType<NonNullable<typeof createInputConsumptionObserver>>
    >[] = [];
    await options.integration.bindTurnRouteTokens(
      options.lineage.launchId,
      options.tokens,
      sessionCollector
        ? {
            lineage,
            declarations: helperDeclarations,
            registerCredentialValues: (values) => {
              sessionCollector(values);
              for (const value of values)
                if (value && !credentialValues.includes(value)) credentialValues.push(value);
            },
          }
        : undefined,
      selectActionClient(
        skillSupply,
        mcpServerIds.length ? packageManifest.supply?.mcpServers : undefined,
        options.signal
      ),
      async (path, request, kind) => {
        if (interrupted || nativeSettled) return;
        for (const observe of inputObservers) await observe(path, request, kind);
      }
    );
    const clock = options.clock ?? SYSTEM_WORKER_CLOCK;
    const controlOptions = {
      recordLifecycleFact: timeline.record,
      baseUrl: '/worker-control',
      fetch: options.fetch ?? options.integration.workerControlFetch,
      lineage,
      token: options.tokens.controlToken,
    };
    const session =
      clock === SYSTEM_WORKER_CLOCK
        ? new WorkerControlClient(controlOptions)
        : createWorkerControlClientWithClock(controlOptions, clock);
    controlSession = session;

    progress.stage = 'worker_control_ready';
    if (!interrupted) {
      try {
        await waitForWorkerControlReadiness(
          () => recordWorkerHeartbeat(session, writer, 'starting', controlAbortController.signal),
          controlAbortController,
          clock
        );
        workerControlReady = true;
      } catch (error) {
        if (!interrupted) {
          throw error;
        }
      }
    }
    if (interrupted) {
      progress.stage = null;
      terminalOutcomeAttempted = true;
      terminalPublication = writeAndReportTerminalOutcome(
        writer,
        workerControlReady ? session : null,
        {
          status: 'interrupted',
          stopReason: 'aborted',
        },
        timeline,
        undefined,
        undefined,
        undefined,
        options.beforeFinalStatus,
        options.onFinalStatusStarting
      );
      await terminalPublication;
      return { status: 'interrupted' };
    }

    heartbeat = runWorkerHeartbeatLoop(
      session,
      writer,
      heartbeatAbortController.signal,
      heartbeatDelivery,
      () => (residentTurn ? 'running' : 'starting'),
      clock
    );
    // Live rejection stops the same control owner immediately, including pending delivery.
    const heartbeatFailure = new Promise<never>((_resolve, reject) => {
      void heartbeat!.then(
        () => {
          if (!heartbeatAbortController.signal.aborted)
            reject(new Error('Worker control stopped before final status acceptance.'));
        },
        (error: unknown) => {
          if (isCancellationDeliveryFailure(error)) return;
          controlAbortController.abort(error);
          reject(error);
        }
      );
    });
    heartbeatFailure.catch(() => undefined);

    progress.stage = 'native_spawn';
    options.beforeNativeInput?.(turnInput);
    /** Has Core told when the native work processes this input. It needs the mark of its submission. */
    const watchInput = (identity: string, input: string, isInstruction = false) => {
      const observe = createInputConsumptionObserver?.(
        options.adapterId,
        identity,
        input,
        (event) => writer.writeAndAppendEvent(event),
        isInstruction
      );
      if (observe) inputObservers.push(observe);
    };
    if (options.leaseId) watchInput(options.leaseId, turnInput);
    // A returned handle transfers cleanup ownership, even when native intake is unproved.
    const startedTurn = await options.resident.startTurn({
      signal: AbortSignal.any([options.signal, controlAbortController.signal]),
      recordLifecycleFact: timeline.record,
      ...(options.onInputAccepted ? { onInputAccepted: options.onInputAccepted } : {}),
      llmRoute,
      allowedLlmRoutes,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      mcpServerIds,
      runtimeCapture: {
        captureCoverage,
        nativeLogMaxBytes: packageManifest.observability?.evidence?.nativeLogMaxBytes,
        authoredVersion: packageManifest.agent?.runtimeVersion,
        credentialValues,
        emit: (record, body) => writer.writeObservation(record, body),
        stopDelivery: () => writer.stopObservationDelivery(),
        packageSnapshotId: lineage.packageSnapshotId,
      },
      ...(provenanceDeclaration
        ? { runtimeProvenance: { ...provenanceDeclaration, lineage } }
        : {}),
      skillTargetPaths: skillSupply.map((skill) => ({
        id: skill.id,
        targetPath: skill.materialization.targetPath,
      })),
      turnDirectory: options.turnDirectory,
      turnId: lineage.turnId,
      turnInput,
      workingDirectory: cwd,
    });
    // Observe both outcomes before transcript I/O; the derived promise never rejects, so a
    // pending writer cannot expose exceptional settlement at the process rejection boundary.
    timeline.record({ label: 'native_accepted' });
    const settlement = startedTurn.settled.then(
      (result) => {
        nativeSettled = true;
        options.onNativeSettlement?.(result);
        timeline.record({
          label: 'terminal',
          reason: result.status === 'length' ? 'failed' : result.status,
        });
        return {
          kind: 'settled' as const,
          result,
        };
      },
      (error: unknown) => {
        nativeSettled = true;
        options.onNativeSettlement?.(undefined);
        timeline.record({ label: 'terminal', reason: 'rejected' });
        return { error };
      }
    );
    residentTurn = startedTurn;
    progress.stage = null;
    if (interrupted) {
      // Observe an already-settled late handle before considering delivery to it.
      if (options.onNativeSettlement) await Promise.resolve();
      onInterrupt();
    }
    const { steer } = startedTurn;
    options.onStarted(
      steer
        ? {
            settled: startedTurn.settled,
            interrupt: (deadline) => startedTurn.interrupt(deadline),
            steer: (instruction, deadline) => {
              // The native work can process it before it answers.
              watchInput(instruction.inputItemId, instruction.input, true);
              return steer.call(startedTurn, instruction, deadline);
            },
          }
        : startedTurn
    );
    session.enablePostLaunchRecovery();
    let adapterResult: Awaited<WorkerResidentTurn['settled']>;
    // A resident host that ends on its own fails the Turn; it is not an interrupt, and the ended
    // host is the proof that its native work stopped.
    const hostEndedError = new Error('Resident host ended during the Turn.');
    let cancelledAppendFailure: unknown;
    try {
      if (!interrupted) {
        try {
          await writer.writeAndAppendEvent({
            data: { adapter: options.adapterId, status: 'turn.started' },
            type: 'worker.ready',
          });
        } catch (error) {
          if (!isCancellationDeliveryFailure(error)) throw error;
          if (error !== cancelledLiveOutput) cancelledAppendFailure = error;
        }
      }
      const hostEnded = () => {
        timeline.record({ label: 'host_exit' });
        timeline.record({ label: 'native_stop', reason: 'proved' });
        return { error: hostEndedError };
      };
      const outcome = await Promise.race([
        settlement,
        heartbeatFailure.catch((error: unknown) => ({ error })),
        options.resident.exited.then(hostEnded, hostEnded),
        unprovedStop,
      ]);
      if (!('result' in outcome)) {
        throw outcome.error;
      }
      adapterResult = outcome.result;
      adapterDiagnostics = sanitizeAdapterDiagnostics(adapterResult.diagnostics, credentialValues);
      if (
        cancelledAppendFailure !== undefined &&
        !(adapterResult.status === 'interrupted' && adapterResult.interruptRequested === true)
      )
        throw cancelledAppendFailure;
    } catch (error) {
      // An unproved stop leaves native work that may still run; the Harness must fence it.
      if (error !== hostEndedError && !(await stopStartedTurn(startedTurn))) {
        settlementStopProved = false;
        throw new NativeSettlementUnknownError(error);
      }
      throw error;
    }

    // Ordinary completion keeps lease heartbeats through sealing; owned cancellation already stopped new emissions.
    if (!interrupted) {
      try {
        await Promise.race([
          writer.writeAndAppendEvent({
            data: { adapter: options.adapterId, status: 'turn.settled' },
            type: 'worker.heartbeat',
          }),
          heartbeatFailure,
        ]);
      } catch (error) {
        const requestedInterruption =
          adapterResult.status === 'interrupted' && adapterResult.interruptRequested === true;
        if (
          !isCancellationDeliveryFailure(error) ||
          (error !== cancelledLiveOutput && !requestedInterruption)
        )
          throw error;
      }
    }
    // Turn barrier: loopback requests still in flight are drained, then cut, before collection.
    await Promise.race([
      options.integration.drainTurn(options.lineage.launchId).then(
        (count) => {
          timeline.record({ label: 'loopback_drain', reason: 'proved', count });
          return count;
        },
        (error: unknown) => {
          timeline.record({ label: 'loopback_drain', reason: 'unknown' });
          throw error;
        }
      ),
      heartbeatFailure,
    ]);
    options.signal.removeEventListener('abort', onInterrupt);
    options.onTurnBarrier?.();
    const assistantOutputRejected = containsExactCredentialValue(
      adapterResult.assistantText,
      credentialValues
    );
    // Only the adapter's immutable native-terminal decision can attribute an interruption.
    const selfStopped =
      adapterResult.status === 'interrupted' && adapterResult.interruptRequested !== true;
    const status =
      assistantOutputRejected || selfStopped
        ? 'failed'
        : adapterResult.status === 'length'
          ? 'blocked'
          : adapterResult.status;

    if (adapterResult.assistantText && status !== 'interrupted' && !assistantOutputRejected) {
      await Promise.race([
        writer.writeAssistantMessage({
          status: status === 'blocked' ? 'failed' : status,
          text: adapterResult.assistantText,
        }),
        heartbeatFailure,
      ]);
    }
    if (status === 'failed') {
      // Adapter summaries are already normalized; shared code never reads native protocol fields.
      adapterDiagnostics.failureCause = assistantOutputRejected
        ? 'Assistant output contained a credential value.'
        : selfStopped
          ? 'Worker runtime stopped on its own without an OpenKit interrupt request.'
          : (adapterDiagnostics.failureCause ??
            summarizeProcessOutput(adapterResult.stopReason, credentialValues));
    }
    const terminalInput: WorkerTerminalOutcomeInput = {
      ...(Object.keys(adapterDiagnostics).length > 0 ? { diagnostics: adapterDiagnostics } : {}),
      status,
      stopReason:
        status === 'completed'
          ? 'completed'
          : status === 'blocked'
            ? 'length'
            : status === 'interrupted'
              ? 'aborted'
              : 'error',
    };
    terminalOutcomeAttempted = true;
    terminalPublication = writeAndReportTerminalOutcome(
      writer,
      session,
      terminalInput,
      timeline,
      controlAbortController.signal,
      stopHeartbeats,
      interrupted ? cancelledLiveOutput : undefined,
      options.beforeFinalStatus,
      options.onFinalStatusStarting
    );
    // Publication joins heartbeat failure itself; an orderly schedule stop is not a race loser.
    await terminalPublication;
    return {
      ...(adapterResult.nativeEvidence ? { nativeEvidence: adapterResult.nativeEvidence } : {}),
      status,
    };
  } catch (error) {
    // Only queued cancellation carries this exact reason; admitted preparation keeps its own failure.
    if (
      interrupted &&
      residentTurn === null &&
      !terminalOutcomeAttempted &&
      error === options.signal.reason
    ) {
      progress.stage = null;
      terminalOutcomeAttempted = true;
      terminalPublication = writeAndReportTerminalOutcome(
        writer,
        workerControlReady ? controlSession : null,
        { status: 'interrupted', stopReason: 'aborted' },
        timeline,
        controlAbortController.signal,
        stopHeartbeats,
        cancelledLiveOutput,
        options.beforeFinalStatus,
        options.onFinalStatusStarting
      );
      await terminalPublication;
      return { status: 'interrupted' };
    }
    if (!terminalOutcomeAttempted) {
      terminalOutcomeAttempted = true;
      // Keep the deciding native failure while the settlement wrapper retains cleanup ownership.
      const failure = error instanceof NativeSettlementUnknownError ? error.cause : error;
      timeline.record({ label: 'terminal', reason: 'failed' });
      const failureMessage = failure instanceof Error ? failure.message : String(failure);
      const heartbeatDetail = isClosingControlRefusal(failure)
        ? controlSession?.[workerHeartbeatFailureDetail]()
        : null;
      const canCleanBeforeFinal =
        settlementStopProved && !(error instanceof NativeSettlementUnknownError);
      terminalPublication = writeAndReportTerminalOutcome(
        writer,
        workerControlReady && !controlAbortController.signal.aborted ? controlSession : null,
        {
          diagnostics: sanitizeAdapterDiagnostics(
            {
              ...adapterDiagnostics,
              native: heartbeatDetail ? `${failureMessage} ${heartbeatDetail}` : failureMessage,
            },
            credentialValues
          ),
          status: 'failed',
          stopReason: 'error',
        },
        timeline,
        controlAbortController.signal,
        stopHeartbeats,
        undefined,
        canCleanBeforeFinal ? options.beforeFinalStatus : undefined,
        canCleanBeforeFinal ? options.onFinalStatusStarting : undefined
      );
      // Failure to publish cannot replace the deciding native, Integration, or control failure.
      await terminalPublication.catch(() => undefined);
    }
    throw error;
  } finally {
    options.signal.removeEventListener('abort', onInterrupt);
    controlSession?.disablePostLaunchRecovery();
    heartbeatAbortController.abort();
    controlAbortController.abort();
    // Cancellation is not a join: settle both race losers and every queued live acknowledgement first.
    await Promise.allSettled([
      heartbeat,
      ...heartbeatDelivery.requests,
      terminalPublication,
      writer.drainLiveEvents(),
    ]);
    try {
      await options.integration.clearTurnRouteTokens(options.lineage.launchId);
    } catch (error) {
      // Report both failures after the native stop proof has decided directory ownership.
      progress.routeCleanupFailure = { error };
    }
    if (ownedTurnDirectory) {
      await cleanupOwnedDirectory(ownedTurnDirectory, {
        stopProved: settlementStopProved,
      }).catch(() => undefined);
    }
  }
}

/**
 * Requires the Turn's AEP runtime-env declarations to name exactly the session-static
 * environment delivered with `session.open`; a binding cannot apply a changed declaration.
 */
function requireSessionRuntimeEnvironment(
  packageManifest: WorkerShimPackageManifest,
  sessionNames: ReadonlySet<string>
): void {
  const declared = resolveRuntimeCredentialNames(packageManifest);
  if (
    declared.size !== sessionNames.size ||
    [...declared].some((name) => !sessionNames.has(name))
  ) {
    throw new Error('Runtime environment credential materialization is invalid.');
  }
}

/** Reads the optional AEP request lineage. */
function resolveRequestId(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('Worker request lineage is invalid.');
  }
  return value;
}

/** Minimal immutable AEP projection consumed by the worker shim. */
interface WorkerShimPackageManifest {
  /** Snapshot identity checked against the Shim input owner. */
  snapshotId?: unknown;
  /** Exact immutable observation admission binding projected by Core. */
  observability?: { captureCoverage?: unknown; evidence?: { nativeLogMaxBytes?: number } };
  /** Authored runtime label; it provides no binary measurement. */
  agent?: { runtimeVersion?: string };
  /** Package-owned lineage fields consumed by the worker supervisor. */
  scope?: {
    /** Request that owns this worker Turn, when present. */
    requestId?: unknown;
    launchId?: unknown;
    threadId?: unknown;
    turnId?: unknown;
    workspaceId?: unknown;
  };
  /** Sandbox Integration bindings and selected adapter declaration. */
  control?: {
    /** Static worker-side adapter selector. */
    adapter?: {
      /** Generic shim discriminator. */
      kind?: unknown;
      /** Opaque static registry key. */
      targetRuntime?: unknown;
    };
    /** Fixed sandbox-local Integration route bindings. */
    bindings?: unknown;
    /** Required Sandbox Integration control mode. */
    mode?: unknown;
    /** Durable transcript and optional provenance declaration. */
    transcript?: {
      /** Optional fixed native provenance outputs. */
      runtimeProvenance?: unknown;
    };
  };
  /** Resolved environment credential declarations. */
  credentials?: {
    /** Backend-materialized credential targets. */
    declarations?: unknown;
  };
  /** Private OpenKit extension payload. */
  extensions?: {
    /** Turn input plus explicitly retired native overrides. */
    openkit?: {
      /** Retired native command override. */
      codexCommand?: unknown;
      /** Retired native final-message override. */
      resultMessagePath?: unknown;
      /** Private per-turn worker input. */
      turnInput?: unknown;
      sessionWorkspace?: { layout?: { slots?: unknown } };
    };
  };
  /** Resolved worker inference declaration. */
  llm?: {
    /** Closed routing mode governing the allowed route set. */
    mode?: unknown;
    /** Logical model selected from the allowed route set. */
    preferredLogicalModelId?: unknown;
    /** Recorded preference, validated before native effects. */
    reasoningEffort?: unknown;
    /** Non-empty allowed route set. */
    routes?: unknown;
  };
  /** Generic shim process declaration. */
  runtime?: {
    /** Immutable resolved public environment core. */
    environment?: unknown;
    /** Fixed generic shim command and worker cwd. */
    command?: {
      /** Exact generic shim argv. */
      argv?: unknown;
      /** Worker-visible native cwd. */
      workingDirectory?: unknown;
    };
  };
  /** Static inert supply declarations. */
  supply?: {
    /** Catalog-resolved MCP server declarations. */
    mcpServers?: unknown;
    /** Skill metadata supplied by NanoCore. */
    skills?: unknown;
  };
  /** Worker-local capability route declaration. */
  capabilities?: {
    /** Whether the worker capability route is callable. */
    mode?: unknown;
    /** Fixed worker capability protocol. */
    protocol?: unknown;
    /** Exact enabled operation set. */
    routes?: unknown;
  };
  /** Worker-visible workspace declarations. */
  workspace?: {
    /** Exact generated output declarations. */
    outputs?: unknown;
    /** Materialized worker inputs. */
    inputs?: unknown;
    /** Declared worker workspace root. */
    root?: unknown;
  };
}

/** Turn-derived runtime provenance output declaration projected into an AEP. */
type RuntimeProvenanceDeclaration = Omit<WorkerAdapterRuntimeProvenance, 'lineage'>;

/** Worker-local materialization metadata for static Skill supply. */
interface RuntimeSupplyMaterialization {
  /** Runtime-neutral materialization kind. */
  kind: string;
  /** Worker-local metadata directory. */
  targetPath: string;
}

/** Selected immutable Skill tree installed before native startup. */
interface RuntimeSkillSupply {
  /** Stable catalog id. */
  id: string;
  /** Optional pinned catalog version. */
  version?: string;
  /** Optional catalog source reference. */
  sourceRef?: string;
  /** Named complete-tree digest encoding from the admitted catalog version. */
  digestFormat?: unknown;
  /** Complete source-tree integrity declaration. */
  integrity?: unknown;
  /** Runtime-neutral materialization hint. */
  materialization: RuntimeSupplyMaterialization;
  /** Optional compatible adapter ids. */
  allowedRuntimeAdapters?: unknown;
  /** Optional compatible workspace scopes. */
  allowedWorkspaceScopes?: unknown;
  /** Optional policy references. */
  policyRefIds?: unknown;
  /** Optional review state. */
  reviewStatus?: string;
  /** Optional secret references, never values. */
  secretRefIds?: unknown;
}

/** Classifies startup failure without publishing paths, credentials, or child output. */
export function describeWorkerStartupFailure(
  stage: WorkerStartupFailure['stage'],
  cause: unknown
): WorkerStartupFailure {
  const explanation = GitFailureExplanationSchema.safeParse(
    cause instanceof Error && 'explanation' in cause ? cause.explanation : undefined
  );
  if (explanation.success && stage === explanation.data.stage) {
    return { stage, reason: explanation.data.code, explanation: explanation.data };
  }
  const reasons: Readonly<Record<string, WorkerStartupFailure['reason']>> = {
    'Retained Git workspace baseline is unavailable.': 'retained_baseline_unavailable',
    'Retained Git workspace baseline conflicts with the requested commit.':
      'retained_baseline_conflict',
    'Retained Git workspace source is unavailable.': 'retained_source_unavailable',
    'Retained Git workspace source conflicts with the requested origin.':
      'retained_source_conflict',
    'Remote Git workspace initialization failed.': 'git_init_failed',
    'Remote Git commit fetch failed.': 'git_fetch_failed',
    'Remote Git commit is not available from the configured remote.':
      'git_fetch_commit_unavailable',
    'Remote Git commit fetch TLS failed.': 'git_fetch_tls_failed',
    'Remote Git commit fetch transport failed.': 'git_fetch_transport_failed',
    'Remote Git commit checkout failed.': 'git_checkout_failed',
    'Worker control readiness timed out.': 'control_timeout',
  };
  const code = cause instanceof Error && 'code' in cause ? cause.code : null;
  const reason =
    code === 'ENOENT'
      ? 'missing_file'
      : code === 'EACCES' || code === 'EPERM'
        ? 'permission_denied'
        : cause instanceof SyntaxError
          ? 'invalid_json'
          : cause instanceof Error
            ? Object.hasOwn(reasons, cause.message)
              ? reasons[cause.message]!
              : 'failed'
            : 'failed';
  return { stage, reason };
}

/**
 * Seals one terminal and reports its exact sequence after live acknowledgement, or records incomplete cancellation output under the accepted first-final exception.
 *
 * @param writer Durable worker transcript writer.
 * @param client Existing session coordinator, or null when live publication is unavailable.
 * @param input Worker-local terminal outcome.
 * @param timeline Shared recorder frozen synchronously before terminal transcript sealing.
 * @param signal Existing control-delivery cancellation; no fresh publication authority or retry budget is created.
 * @param stopHeartbeats Joins the live heartbeat owner after output acknowledgement and before terminal submission.
 * @param cancellationReason Exact local ordinary-output suppression reason for this Turn's owned cancellation.
 */
async function writeAndReportTerminalOutcome(
  writer: WorkerTranscriptWriter,
  client: WorkerControlClient | null,
  input: WorkerTerminalOutcomeInput,
  timeline: TurnTimeline,
  signal?: AbortSignal,
  stopHeartbeats?: () => Promise<void>,
  cancellationReason?: Error,
  beforeFinalStatus?: () => Promise<void>,
  onFinalStatusStarting?: () => void
): Promise<void> {
  const cancellationFinal =
    cancellationReason !== undefined &&
    input.status === 'interrupted' &&
    input.stopReason === 'aborted';
  let cancellationDelivery: PromiseSettledResult<unknown>[] | undefined;
  if (client && cancellationReason) {
    writer.stopLiveEvents(cancellationReason);
    // An entered ordinary request keeps its own acknowledgement; cancellation grants no accepted output.
    cancellationDelivery = await Promise.allSettled([writer.drainLiveEvents(), stopHeartbeats?.()]);
    if (writer.liveEventsIncomplete)
      input = {
        ...input,
        diagnostics: {
          ...input.diagnostics,
          transcript: 'incomplete',
          runtimeCapture: 'incomplete',
        },
      };
  }
  let snapshot: string | undefined;
  try {
    timeline.freeze();
    // Only closed vocabulary, allowlisted signals and bounded numbers enter the timeline; free-text redaction would corrupt numeric JSON.
    if (input.status === 'failed' || timeline.has('host_settlement')) snapshot = timeline.seal();
  } catch {
    // Diagnostics are optional: retain the original terminal evidence and publication outcome.
  }
  const record = await writer.writeTerminalOutcome(
    snapshot !== undefined
      ? { ...input, diagnostics: { ...input.diagnostics, timeline: snapshot } }
      : input
  );
  if (!client) return;
  // Sealing prevents new events from extending the barrier on normal and exceptional closeout.
  if (cancellationDelivery) {
    for (const result of cancellationDelivery)
      if (
        result.status === 'rejected' &&
        result.reason !== cancellationReason &&
        !(cancellationFinal && isClosingControlRefusal(result.reason))
      )
        throw result.reason;
  } else {
    await writer.drainLiveEvents();
    // Core can revoke the lease before returning final status. Join the entered heartbeat without aborting its delivery.
    await stopHeartbeats?.();
  }
  signal?.throwIfAborted();
  const terminalData = WorkerCanonicalTerminalEventDataSchema.parse(record.event.data);

  await beforeFinalStatus?.();
  onFinalStatusStarting?.();
  await client.recordFinalStatus({ ...terminalData, sequence: record.sequence }, signal);
}

/** Only the typed closing-lease refusal can leave an owned cancellation's separate final operation available. */
function isClosingControlRefusal(error: unknown): boolean {
  return (
    error instanceof WorkerControlError &&
    error.status === 403 &&
    error.code === 'worker_control_lease_not_live'
  );
}

/**
 * Bounds the initial worker-control heartbeat and command poll.
 *
 * @param readiness Starts the initial control cycle after the deadline is armed.
 * @param controller Control controller to abort on timeout.
 * @returns Completed initial control cycle.
 * @throws A stable readiness timeout when NanoCore does not respond in time.
 */
async function waitForWorkerControlReadiness<T>(
  readiness: () => Promise<T>,
  controller: AbortController,
  clock: WorkerClock = SYSTEM_WORKER_CLOCK
): Promise<T> {
  const deadline = createLifecycleDeadline(LIFECYCLE_DEFAULTS.workerControlReadinessMs, 0, clock);
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const timeoutAbort = clock === SYSTEM_WORKER_CLOCK ? null : new AbortController();
  const expireReadiness = (reject: (reason?: unknown) => void) => {
    const error = new Error('Worker control readiness timed out.');
    controller.abort(error);
    reject(error);
  };
  const timeoutFailure = new Promise<never>((_resolve, reject) => {
    if (!timeoutAbort) {
      timeout = setTimeout(() => expireReadiness(reject), deadline.remainingMs());
      return;
    }
    void clock.sleep(deadline.remainingMs(), timeoutAbort.signal).then(
      () => {
        if (!timeoutAbort.signal.aborted) expireReadiness(reject);
      },
      () => undefined
    );
  });
  if (timeoutAbort) {
    timeoutFailure.catch(() => undefined);
  }

  let request: Promise<T> | null = null;
  try {
    request = readiness();
    return await Promise.race([request, timeoutFailure]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
    timeoutAbort?.abort();
    await request?.catch(() => undefined);
  }
}

/** Validates the complete native holder contract; old Gateway projections acquire no Login capability. */
function isNativeLoginPackage(manifest: WorkerShimPackageManifest): boolean {
  const record: unknown = manifest;
  const declarations =
    isRecord(record) &&
    isRecord(record.credentials) &&
    Array.isArray(record.credentials.declarations)
      ? record.credentials.declarations
      : [];
  if (
    declarations.some(
      (value) =>
        isRecord(value) &&
        value.visibility === 'runtime-token' &&
        value.consumer !== 'codex-login' &&
        value.consumer !== 'credential-helper'
    )
  )
    throw new Error('Unknown runtime credential consumer.');
  if (
    manifest.llm?.mode !== 'harness' &&
    !declarations.some(
      (value) =>
        isRecord(value) && value.visibility === 'runtime-token' && value.consumer === 'codex-login'
    )
  )
    return false;
  const parsed = AgentEnvironmentPackageSchema.parse(manifest);
  if (parsed.llm.mode !== 'harness')
    throw new Error('Native Login requires explicit harness mode.');
  return true;
}

/** Reads the actual fixed package and its session lineage before installing a private native holder. */
export async function readWorkerSessionHostManagedLogin(
  packagePath: string,
  identity: { launchId: string; threadId: string; workspaceId: string; adapterId: string }
): Promise<boolean> {
  const manifest = await readWorkerShimPackage(packagePath);
  for (const key of ['launchId', 'threadId', 'workspaceId'] as const)
    if (manifest.scope?.[key] !== identity[key])
      throw new Error('Native Login package lineage disagrees.');
  const enabled = isNativeLoginPackage(manifest);
  if (enabled && identity.adapterId !== 'codex')
    throw new Error('Native Login requires the Codex binding.');
  return enabled;
}

/** Initializes the admitted session workspace and reports a new Git checkout before the resident runtime opens. */
export async function initializeSessionWorkspace(
  packagePath: string,
  sessionDir: string,
  identity: { launchId: string; threadId: string; workspaceId: string }
): Promise<{ commit: string; tree: string } | null> {
  const manifest = await readWorkerShimPackage(packagePath);
  isNativeLoginPackage(manifest);
  for (const key of ['launchId', 'threadId', 'workspaceId'] as const) {
    if (manifest.scope?.[key] !== identity[key])
      throw new Error('Initial workspace package lineage disagrees.');
  }
  await materializeRuntimeSupply(manifest);
  await prepareGeneratedOutputSlot(manifest, packagePath, identity.launchId);
  const inputs = resolveWorkspaceInputs(manifest);
  const root = manifest.workspace?.root;
  if (typeof root !== 'string' || !root) throw new Error('Initial workspace root is unavailable.');
  const slots = manifest.extensions?.openkit?.sessionWorkspace?.layout?.slots;
  if (!Array.isArray(slots)) throw new Error('Initial workspace slots are unavailable.');
  const gitBaseline = await materializeWorkspaceGitInputs(inputs, root, sessionDir);
  for (const slot of slots) {
    if (
      isRecord(slot) &&
      slot.kind === 'worktree' &&
      slot.access === 'read-write' &&
      !inputs.some((input) => input.target === slot.path)
    ) {
      if (typeof slot.path !== 'string') throw new Error('Initial workspace slot is invalid.');
      await initializeEmptyWorkspaceSlot(root, slot.path);
    }
  }
  return gitBaseline;
}

/** Clears only the declared generated output of the admitted package's private control namespace before native work. */
async function prepareGeneratedOutputSlot(
  manifest: WorkerShimPackageManifest,
  packagePath: string,
  launchId: string
): Promise<void> {
  const slots = manifest.extensions?.openkit?.sessionWorkspace?.layout?.slots;
  if (!Array.isArray(slots)) return;
  const outputSlots = slots.filter((slot) => isRecord(slot) && slot.id === 'turn-output');
  if (outputSlots.length === 0) return;
  const slot = outputSlots[0];
  if (manifest.scope?.launchId !== launchId)
    throw new Error('Generated output package lineage disagrees.');
  const { root } = workerSessionInputPaths(launchId);
  const outputPath = `${root}/outputs`;
  if (
    outputSlots.length !== 1 ||
    !isRecord(slot) ||
    slot.kind !== 'output' ||
    slot.path !== outputPath ||
    slot.access !== 'read-write' ||
    slot.retention !== 'turn' ||
    !Array.isArray(slot.allowedSourceKinds) ||
    slot.allowedSourceKinds.length !== 1 ||
    slot.allowedSourceKinds[0] !== 'generated' ||
    !Array.isArray(slot.allowedMaterializationModes) ||
    slot.allowedMaterializationModes.length !== 1 ||
    slot.allowedMaterializationModes[0] !== 'create-empty' ||
    !Array.isArray(manifest.workspace?.outputs) ||
    !manifest.workspace.outputs.some(
      (output) =>
        isRecord(output) &&
        output.id === 'turn-output-root' &&
        output.path === outputPath &&
        output.registerAsArtifacts === true &&
        output.retention === 'sync-on-turn-end'
    )
  )
    throw new Error('Generated output requires the exact AgentSession-private slot.');
  // The fixed package-config path identifies the already admitted physical control namespace.
  const sessionRoot = dirname(dirname(packagePath));
  const target = join(sessionRoot, 'outputs');
  await initializeEmptyWorkspaceSlot(sessionRoot, target);
  await rm(target, { recursive: true, force: true });
  await initializeEmptyWorkspaceSlot(sessionRoot, target);
}

/**
 * Reads and parses the worker-visible Agent Environment Package file.
 *
 * @param packagePath Worker-visible package manifest path.
 * @returns Minimal package manifest used by the shim.
 */
async function readWorkerShimPackage(packagePath: string): Promise<WorkerShimPackageManifest> {
  return JSON.parse(await readFile(packagePath, 'utf8')) as WorkerShimPackageManifest;
}

/**
 * Validates the three fixed local Integration route families and distinct token references.
 *
 * @param value Untrusted AEP control bindings.
 * @throws When any route or token reference differs from the closed local contract.
 */
function validateSandboxIntegrationBindings(value: unknown): void {
  const expected = {
    capabilities: '/capabilities/',
    inference: '/inference/',
    workerControl: '/worker-control/',
  } as const;

  if (!isRecord(value) || Object.keys(value).length !== 3) {
    throw new Error('Worker shim requires the three Sandbox Integration bindings.');
  }
  const declaredTokenRefs = Object.keys(expected).map((family) => {
    const binding = value[family];
    return isRecord(binding) && typeof binding.tokenRef === 'string' ? binding.tokenRef : null;
  });
  if (new Set(declaredTokenRefs).size !== 3) {
    throw new Error('Worker shim requires distinct Integration token references.');
  }
  const tokenRefs = new Set<string>();
  for (const [family, pathPrefix] of Object.entries(expected)) {
    const binding = value[family];
    if (
      !isRecord(binding) ||
      binding.pathPrefix !== pathPrefix ||
      typeof binding.tokenRef !== 'string' ||
      !binding.tokenRef.startsWith('runtime://openkit/') ||
      Object.keys(binding).length !== 2
    ) {
      throw new Error(`Worker shim requires the fixed ${family} Integration binding.`);
    }
    tokenRefs.add(binding.tokenRef);
  }
  if (tokenRefs.size !== 3) {
    throw new Error('Worker shim requires distinct Integration token references.');
  }
}

/**
 * Resolves the exact catalog-selected MCP server ids exposed to the native adapter.
 *
 * @param packageManifest Worker-visible AEP.
 * @returns Stable MCP server ids, or an empty list when capability access is disabled.
 * @throws When an enabled capability declaration or server id is malformed.
 */
function resolveWorkerMcpServerIds(packageManifest: WorkerShimPackageManifest): string[] {
  const capabilities = packageManifest.capabilities;
  if (!capabilities || capabilities.mode === 'disabled') {
    if (capabilities?.routes !== undefined && JSON.stringify(capabilities.routes) !== '[]') {
      throw new Error('Disabled worker capabilities cannot declare routes.');
    }
    return [];
  }
  if (
    capabilities.mode !== 'enabled' ||
    capabilities.protocol !== 'openkit-worker-capability-v1' ||
    !Array.isArray(capabilities.routes) ||
    capabilities.routes.length !== WORKER_MCP_CAPABILITY_ROUTES.length ||
    capabilities.routes.some((route, index) => route !== WORKER_MCP_CAPABILITY_ROUTES[index])
  ) {
    throw new Error('Worker shim requires the exact enabled MCP capability routes.');
  }
  const servers = packageManifest.supply?.mcpServers;
  if (!Array.isArray(servers) || servers.length === 0) {
    throw new Error('Enabled worker MCP capabilities require selected server supply.');
  }
  const ids = servers.map((server) =>
    isRecord(server) && typeof server.id === 'string' ? server.id : ''
  );
  if (ids.some((id) => !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id))) {
    throw new Error('Worker MCP server supply contains an invalid id.');
  }
  if (new Set(ids).size !== ids.length) {
    throw new Error('Worker MCP server supply contains duplicate ids.');
  }
  // All selected schemas remain in AEP admission; this fixed native surface never changes with vendor selection.
  return [...(ids.includes('openkit-work') ? ['openkit-work'] : []), '_discovery'];
}

/**
 * Validates the fixed runtime provenance declaration before process launch or file creation.
 *
 * @param value Untrusted package manifest value.
 * @param lineage Exact Core-admitted Thread and Turn identities.
 * @param adapterId Stable adapter selected by the owning Harness.
 * @returns Valid declaration, or null when runtime provenance is not requested.
 * @throws When a present declaration differs from the canonical AEP projection.
 */
function parseRuntimeProvenanceDeclaration(
  value: unknown,
  lineage: Pick<WorkerLineage, 'threadId' | 'turnId'>,
  adapterId: string
): RuntimeProvenanceDeclaration | null {
  if (value === undefined) {
    return null;
  }
  const paths = workerTurnCapturePaths(lineage.threadId, adapterId, lineage.turnId);
  if (
    !isRecord(value) ||
    value.rawStreamsRoot !== paths.rawStreamsRoot ||
    value.streamManifestPath !== paths.streamManifestPath ||
    value.nativeOriginIndexPath !== paths.nativeOriginIndexPath ||
    !Number.isSafeInteger(value.maxTotalBytes) ||
    Number(value.maxTotalBytes) <= 0 ||
    !Number.isSafeInteger(value.maxStreamCount) ||
    Number(value.maxStreamCount) <= 0
  ) {
    throw new Error('Invalid runtime provenance declaration.');
  }

  return value as unknown as RuntimeProvenanceDeclaration;
}

/**
 * Materializes catalog-resolved runtime supply from one AEP snapshot.
 *
 * @param packageManifest Parsed worker package manifest.
 */
async function materializeRuntimeSupply(packageManifest: WorkerShimPackageManifest): Promise<void> {
  for (const skill of resolveSkillSupply(packageManifest.supply?.skills)) {
    await materializeSkillSupply(skill);
  }
}

/**
 * Verifies one complete installed Skill against its admitted immutable tree.
 *
 * @param skill Catalog-resolved Skill supply entry.
 */
async function materializeSkillSupply(skill: RuntimeSkillSupply): Promise<void> {
  const skillMarkdown = join(skill.materialization.targetPath, 'SKILL.md');
  try {
    await access(skillMarkdown);
  } catch {
    throw skillSupplyError(
      'missing_skill_file',
      skill.id,
      `Skill ${skill.id} is missing SKILL.md at ${skill.materialization.targetPath}`
    );
  }
  let actualDigest: string;
  try {
    actualDigest = digestOpenKitTree(skill.materialization.targetPath).digest;
  } catch {
    throw skillSupplyError(
      'digest_mismatch',
      skill.id,
      `Skill ${skill.id}: Installed Skill tree does not match its admitted digest.`
    );
  }
  if (
    skill.digestFormat !== OPENKIT_TREE_DIGEST_FORMAT ||
    !isRecord(skill.integrity) ||
    actualDigest !== skill.integrity.sha256
  ) {
    throw skillSupplyError(
      'digest_mismatch',
      skill.id,
      `Skill ${skill.id}: Installed Skill tree does not match its admitted digest.`
    );
  }
}

/**
 * Resolves Skill supply records from package data and fails closed on any damaged or unsupported entry.
 *
 * @param value Candidate supply array.
 * @returns Skill supply records that declare a worker-local materialization target.
 */
function resolveSkillSupply(value: unknown): RuntimeSkillSupply[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw skillSupplyError(
      'invalid_supply_list',
      null,
      'Worker package Skill supply list is invalid.'
    );
  }

  const resolved: RuntimeSkillSupply[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of value.entries()) {
    const rawId = isRecord(entry) && typeof entry.id === 'string' ? entry.id.trim() : null;
    const safeEntry = safeSkillSupplyEntry(rawId);
    const label = safeEntry ?? `#${index + 1}`;
    if (
      !isRuntimeSkillSupply(entry) ||
      !rawId ||
      entry.materialization.targetPath.trim().length === 0
    ) {
      throw skillSupplyError(
        'unsupported_entry',
        safeEntry,
        `Skill ${label} cannot be placed: unsupported or malformed supply entry.`
      );
    }
    if (seen.has(entry.id)) {
      throw skillSupplyError(
        'unsupported_entry',
        safeEntry,
        `Skill ${label} cannot be placed: duplicate supply entry.`
      );
    }
    seen.add(entry.id);
    resolved.push(entry);
  }
  return resolved;
}

/** Projects a Skill identifier into the closed wire grammar, or null when it is not a safe identifier. */
function safeSkillSupplyEntry(id: string | null): string | null {
  if (!id) return null;
  const parsed = HarnessSkillSupplyRefusalSchema.shape.entry.safeParse(id);
  return parsed.success ? parsed.data : null;
}

/** Creates an Error carrying the closed value-free Skill supply refusal metadata. */
function skillSupplyError(
  problem: HarnessSkillSupplyRefusal['problem'],
  id: string | null,
  message: string
): Error {
  return Object.assign(new Error(message), {
    skillSupply: { entry: safeSkillSupplyEntry(id), problem } satisfies HarnessSkillSupplyRefusal,
  });
}

/**
 * Checks whether a value is a materializable Skill supply entry.
 *
 * @param value Candidate package value.
 * @returns True when the value can be safely materialized as Skill supply metadata.
 */
function isRuntimeSkillSupply(value: unknown): value is RuntimeSkillSupply {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    isRuntimeSupplyMaterialization(value.materialization) &&
    value.materialization.kind === 'filesystem-copy'
  );
}

/**
 * Checks whether a value is a supply materialization hint.
 *
 * @param value Candidate package value.
 * @returns True when the value carries a materialization kind and target path.
 */
function isRuntimeSupplyMaterialization(value: unknown): value is RuntimeSupplyMaterialization {
  return isRecord(value) && typeof value.kind === 'string' && typeof value.targetPath === 'string';
}

/**
 * Rejects every retired native command or final-message override before adapter preparation.
 *
 * @param packageManifest Worker-visible AEP.
 * @param environment Sandbox environment.
 * @throws Error when a retired override is present.
 */
function rejectRetiredWorkerOverrides(
  packageManifest: WorkerShimPackageManifest,
  environment: WorkerShimEnvironment
): void {
  if (
    environment.OPENKIT_CODEX_COMMAND !== undefined ||
    packageManifest.extensions?.openkit?.codexCommand !== undefined
  ) {
    throw new Error('Retired worker command override is not supported.');
  }
  if (packageManifest.extensions?.openkit?.resultMessagePath !== undefined) {
    throw new Error('Retired worker result-message override is not supported.');
  }
}

/**
 * Validates the fixed generic shim command carried by the AEP.
 *
 * @param packageManifest Worker-visible AEP.
 * @throws Error when the command is missing or runtime-native.
 */
function validateWorkerShimCommand(packageManifest: WorkerShimPackageManifest): void {
  const argv = packageManifest.runtime?.command?.argv;

  if (!Array.isArray(argv) || argv.length !== 1 || argv[0] !== 'openkit-worker-shim') {
    throw new Error('Worker shim requires the fixed AEP runtime.command.argv.');
  }
}

/**
 * Resolves the sole opaque adapter selector from the AEP.
 *
 * @param packageManifest Worker-visible AEP.
 * @returns Static registry key.
 * @throws Error when the selector is missing or uses another shim kind.
 */
function resolveWorkerAdapterId(packageManifest: WorkerShimPackageManifest): string {
  const adapter = packageManifest.control?.adapter;

  if (adapter?.kind !== 'openkit-worker-shim' || typeof adapter.targetRuntime !== 'string') {
    throw new Error('Worker shim requires one AEP control.adapter.targetRuntime selector.');
  }

  return adapter.targetRuntime;
}

/**
 * Validates the exact allowed route set and selects its unique preferred route.
 *
 * @param packageManifest Worker-visible AEP.
 * @returns The exact allowed routes and this Turn's preferred route.
 * @throws Error when the mode, selection, route count, or selected shape is invalid.
 */
function resolveWorkerLlmRoutes(packageManifest: WorkerShimPackageManifest): {
  reasoningEffort?: ReasoningEffort | undefined;
  llmRoute: WorkerAdapterLlmRoute;
  allowedLlmRoutes: readonly WorkerAdapterLlmRoute[];
} {
  const reasoningEffort = ReasoningEffortSchema.optional().parse(
    packageManifest.llm?.reasoningEffort
  );
  const mode = packageManifest.llm?.mode;
  const preferredLogicalModelId = packageManifest.llm?.preferredLogicalModelId;
  const routes = packageManifest.llm?.routes;
  if (mode === 'harness') {
    const native = AgentEnvironmentLlmSchema.parse(packageManifest.llm);
    const allowedLlmRoutes = native.routes.map(projectWorkerLlmRoute);
    const llmRoute = allowedLlmRoutes.find((route) => route.id === native.preferredLogicalModelId);
    if (!llmRoute) throw new Error('Native Login preferred route is unavailable.');
    return {
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      llmRoute,
      allowedLlmRoutes,
    };
  }

  if (mode !== 'gateway' && mode !== 'backend-local' && mode !== 'direct-external') {
    throw new Error('Worker shim requires a supported LLM routing mode.');
  }
  if (typeof preferredLogicalModelId !== 'string' || preferredLogicalModelId.length === 0) {
    throw new Error('Worker shim requires one preferred logical model.');
  }
  if (
    !Array.isArray(routes) ||
    routes.length === 0 ||
    (mode !== 'gateway' && routes.length !== 1)
  ) {
    throw new Error('Worker shim requires exactly one resolved LLM route.');
  }
  const preferredRoutes = routes.filter(
    (route): route is Record<string, unknown> =>
      isRecord(route) && route.model === preferredLogicalModelId
  );
  const [route] = preferredRoutes;
  if (preferredRoutes.length !== 1 || !route) {
    throw new Error('Worker shim requires exactly one resolved LLM route for the preferred model.');
  }
  const allowedLlmRoutes = routes.map((candidate) => projectWorkerLlmRoute(candidate));
  if (
    new Set(allowedLlmRoutes.map((candidate) => candidate.model)).size !== routes.length ||
    new Set(allowedLlmRoutes.map((candidate) => candidate.id)).size !== routes.length
  ) {
    throw new Error('Worker shim requires unambiguous logical-model and route identities.');
  }
  const expected =
    mode === 'gateway'
      ? (['placeholder', 'openai-compatible', 'nanocore-gateway'] as const)
      : mode === 'direct-external'
        ? (['environment', 'provider-compatible', 'direct-provider'] as const)
        : (['none', 'backend-local', 'backend-local'] as const);
  if (
    allowedLlmRoutes.some(
      (candidate) =>
        candidate.credentialVisibility !== expected[0] ||
        candidate.endpoint.kind !== expected[1] ||
        candidate.endpoint.upstream?.kind !== expected[2] ||
        candidate.endpoint.workerBaseUrl !== undefined
    )
  ) {
    throw new Error('Worker shim requires matching LLM routing-mode authority.');
  }
  return {
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    llmRoute: allowedLlmRoutes.find((candidate) => candidate.model === preferredLogicalModelId)!,
    allowedLlmRoutes,
  };
}

/** Validates and projects one admitted logical-model route without repairing its core shape. */
function projectWorkerLlmRoute(route: unknown): WorkerAdapterLlmRoute {
  if (!isRecord(route)) throw new Error('Worker shim received an invalid resolved LLM route.');
  const endpoint = route.endpoint;
  if (
    !isNonEmptyString(route.id) ||
    !isNonEmptyString(route.model) ||
    !isNonEmptyString(route.providerInstanceId) ||
    !isRecord(endpoint) ||
    (endpoint.upstream !== undefined && !isRecord(endpoint.upstream)) ||
    (endpoint.workerBaseUrl !== undefined && !isNonEmptyString(endpoint.workerBaseUrl))
  ) {
    throw new Error('Worker shim received an invalid resolved LLM route.');
  }
  const upstream = isRecord(endpoint.upstream) ? endpoint.upstream : undefined;
  if (upstream && upstream.baseUrlRef !== undefined && !isNonEmptyString(upstream.baseUrlRef)) {
    throw new Error('Worker shim received an invalid resolved LLM route.');
  }

  return {
    credentialVisibility:
      route.credentialVisibility as WorkerAdapterLlmRoute['credentialVisibility'],
    endpoint: {
      kind: endpoint.kind as WorkerAdapterLlmRoute['endpoint']['kind'],
      ...(typeof endpoint.workerBaseUrl === 'string'
        ? { workerBaseUrl: endpoint.workerBaseUrl }
        : {}),
      ...(upstream
        ? {
            upstream: {
              kind: upstream.kind as NonNullable<
                WorkerAdapterLlmRoute['endpoint']['upstream']
              >['kind'],
              ...(typeof upstream.baseUrlRef === 'string'
                ? { baseUrlRef: upstream.baseUrlRef }
                : {}),
            },
          }
        : {}),
    },
    id: route.id,
    model: route.model,
    ...(route.modelParameters !== undefined
      ? { modelParameters: projectWorkerModelParameters(route.modelParameters) }
      : {}),
    ...(route.reasoningEffortLevels === undefined
      ? {}
      : {
          reasoningEffortLevels: ReasoningEffortSchema.array().parse(route.reasoningEffortLevels),
        }),
    providerInstanceId: route.providerInstanceId,
  };
}

/** Checks an identity or present optional reference without coercion. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Validates the complete present model descriptor, including positive safe-integer limits, and drops safe additive content. */
function projectWorkerModelParameters(
  value: unknown
): NonNullable<WorkerAdapterLlmRoute['modelParameters']> {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.contextWindow) ||
    typeof value.contextWindow !== 'number' ||
    value.contextWindow <= 0 ||
    !Number.isSafeInteger(value.maxOutputTokens) ||
    typeof value.maxOutputTokens !== 'number' ||
    value.maxOutputTokens <= 0 ||
    !Array.isArray(value.inputModalities) ||
    !value.inputModalities.every(
      (modality) =>
        typeof modality === 'string' &&
        ['text', 'image', 'audio', 'video', 'pdf'].includes(modality)
    ) ||
    typeof value.reasoning !== 'boolean'
  ) {
    throw new Error('Worker shim received invalid resolved LLM model parameters.');
  }
  return {
    contextWindow: value.contextWindow,
    maxOutputTokens: value.maxOutputTokens,
    inputModalities: [...value.inputModalities] as NonNullable<
      WorkerAdapterLlmRoute['modelParameters']
    >['inputModalities'],
    reasoning: value.reasoning,
  };
}

/**
 * Resolves the private per-turn worker input.
 *
 * @param packageManifest Worker-visible AEP.
 * @returns Non-empty turn input.
 * @throws Error when the AEP omits its private turn input.
 */
function resolveWorkerTurnInput(packageManifest: WorkerShimPackageManifest): string {
  const turnInput = packageManifest.extensions?.openkit?.turnInput;

  if (typeof turnInput !== 'string' || turnInput.trim().length === 0) {
    throw new Error('Worker shim requires extensions.openkit.turnInput.');
  }

  return turnInput;
}

/**
 * Resolves the fixed worker-visible native cwd.
 *
 * @param packageManifest Worker-visible AEP.
 * @returns Native worker cwd.
 * @throws Error when the AEP omits its working directory.
 */
function resolveWorkerWorkingDirectory(packageManifest: WorkerShimPackageManifest): string {
  const cwd = packageManifest.runtime?.command?.workingDirectory;

  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new Error('Worker shim requires runtime.command.workingDirectory.');
  }

  return cwd;
}

/**
 * Resolves Git-backed workspace inputs that should produce change-set manifests.
 *
 * @param packageManifest Worker-visible package manifest.
 * @returns Workspace inputs with Git materialization enabled.
 */
function resolveWorkspaceInputs(packageManifest: WorkerShimPackageManifest): WorkspaceGitInput[] {
  const inputs = packageManifest.workspace?.inputs;

  if (!Array.isArray(inputs)) {
    return [];
  }

  return inputs
    .map((input) => readWorkspaceInput(input))
    .filter((input): input is WorkspaceGitInput => input !== null);
}

/**
 * Reads one package workspace input into the shim's minimal manifest shape.
 *
 * @param value Candidate package workspace input.
 * @returns Parsed workspace input or null when unsupported.
 */
function readWorkspaceInput(value: unknown): WorkspaceGitInput | null {
  if (!isRecord(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  const materialization =
    record.materialization &&
    typeof record.materialization === 'object' &&
    !Array.isArray(record.materialization)
      ? (record.materialization as Record<string, unknown>)
      : {};

  if (materialization.strategy !== 'git') {
    return null;
  }

  if (
    typeof record.id !== 'string' ||
    typeof record.target !== 'string' ||
    record.access !== 'read-write'
  ) {
    throw new Error('Git workspace input requires id, target, and read-write access.');
  }

  const source = readRemoteGitWorkspaceSource(record.source);

  return {
    access: record.access,
    id: record.id,
    source,
    target: record.target,
  };
}

/** Reads the one exact remote Git source shape accepted by the worker materializer. */
function readRemoteGitWorkspaceSource(value: unknown): WorkspaceGitInput['source'] {
  if (!isRecord(value)) {
    throw new Error('Git workspace input requires one resolved remote source.');
  }
  const keys = Object.keys(value).sort();
  const expectedKeys = [
    'catalogEntryDigest',
    'commit',
    'kind',
    'sensitivity',
    'sourceId',
    'sourceRef',
    'url',
  ];
  const sensitivity = value.sensitivity;
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index]) ||
    typeof value.catalogEntryDigest !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(value.catalogEntryDigest) ||
    typeof value.commit !== 'string' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.commit) ||
    value.kind !== 'git' ||
    (sensitivity !== 'public' &&
      sensitivity !== 'internal' &&
      sensitivity !== 'confidential' &&
      sensitivity !== 'restricted') ||
    typeof value.sourceId !== 'string' ||
    value.sourceId.length === 0 ||
    typeof value.sourceRef !== 'string' ||
    value.sourceRef.length === 0 ||
    typeof value.url !== 'string'
  ) {
    throw new Error('Git workspace input source shape is invalid.');
  }

  let url: URL;
  try {
    url = new URL(value.url);
  } catch {
    throw new Error('Git workspace input URL must be valid HTTPS.');
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error('Git workspace input URL must be credential-free HTTPS without query or hash.');
  }

  return {
    catalogEntryDigest: value.catalogEntryDigest,
    commit: value.commit,
    kind: 'git',
    sensitivity,
    sourceId: value.sourceId,
    sourceRef: value.sourceRef,
    url: value.url,
  };
}

/**
 * Resolves backend-materialized runtime environment credential names from the AEP.
 *
 * @param packageManifest Worker-visible AEP.
 * @returns Declared runtime environment variable names.
 */
function resolveRuntimeCredentialNames(packageManifest: WorkerShimPackageManifest): Set<string> {
  const names = new Set<string>();
  const declarations = packageManifest.credentials?.declarations;

  if (!Array.isArray(declarations)) {
    return names;
  }
  for (const declaration of declarations) {
    if (
      isRecord(declaration) &&
      declaration.visibility === 'runtime-env' &&
      typeof declaration.targetEnvVarName === 'string'
    ) {
      if (names.has(declaration.targetEnvVarName))
        throw new Error('Runtime environment credential materialization is invalid.');
      names.add(declaration.targetEnvVarName);
    }
  }

  return names;
}

/**
 * Redacts and bounds adapter or local diagnostics before shared terminal merging.
 *
 * @param diagnostics Adapter or local diagnostics.
 * @param credentialValues Exact child credential values to remove.
 * @returns Product-safe non-empty diagnostic summaries.
 */
function sanitizeAdapterDiagnostics(
  diagnostics: Readonly<Record<string, string>> | undefined,
  credentialValues: readonly string[]
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(diagnostics ?? {})
      .map(([key, value]) => [key, summarizeProcessOutput(value, credentialValues)] as const)
      .filter((entry): entry is readonly [string, string] => Boolean(entry[1]))
  );
}

/**
 * Redacts and bounds one process output stream for transcript diagnostics.
 *
 * @param output Raw process output.
 * @param credentialValues Exact child credential values to remove.
 * @returns Redacted output summary, or an empty string when no output exists.
 */
function summarizeProcessOutput(output: string, credentialValues: readonly string[]): string {
  return redactDiagnosticOutput(output, credentialValues).trim().slice(0, 1000);
}

/**
 * Removes exact credentials and common token-bearing fragments from process diagnostics.
 * Quoted field values are consumed as a unit so spaces and escaped quotes cannot leak suffixes.
 *
 * @param output Raw process output.
 * @param credentialValues Exact child credential values to remove.
 * @returns Output with exact values and common secret shapes removed.
 */
export function redactDiagnosticOutput(
  output: string,
  credentialValues: readonly string[]
): string {
  let redacted = output;
  const exactForms = new Set(
    credentialValues.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
  );

  for (const value of exactForms) {
    if (value) {
      redacted = redacted.split(value).join('[redacted]');
    }
  }

  // Only query values end at '&'; elsewhere it can be part of a bare credential.
  const field = String.raw`\b(?:token|secret|password|api[ _-]?key)["']?\s*[:=]\s*`;
  const quotedValue = String.raw`"(?:\\.|[^"\\])*"|'(?:''|\\.|[^'\\])*'`;

  return redacted
    .replace(/\bAuthorization:\s*Bearer\s+\S+/gi, 'Authorization: Bearer [redacted]')
    .replace(
      new RegExp(`((?<![?&])${field})(${quotedValue}|\\S+)`, 'gi'),
      (_match, prefix: string, value: string) => {
        const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
        return `${prefix}${quote}[redacted]${quote}`;
      }
    )
    .replace(new RegExp(`([?&]${field})(${quotedValue}|[^\\s&]+)`, 'gi'), '$1[redacted]')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]+|hf_[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_-]+|okt_[A-Za-z0-9_-]+)\b/g,
      '[redacted]'
    );
}

/** Entered heartbeat deliveries remain owned until the Turn joins them. */
interface WorkerHeartbeatDelivery {
  readonly requests: Set<Promise<boolean>>;
  readonly signal: AbortSignal;
  readonly failures: Set<unknown>;
}

/**
 * Runs one send-start heartbeat schedule. The control client owns the post-launch stream bound.
 *
 * @param client Sole lease-heartbeat and reconnect sequence owner.
 * @param transcript Ordered local/live event owner, sealed before final publication.
 * @param signal Stops scheduling before final submission or at supervisor closeout.
 * @param delivery Retains entered requests and their failures for closeout.
 * @param phase Reports whether the native Turn has started.
 * @returns Promise that resolves on scheduling cancellation and rejects on control or live-event failure.
 */
async function runWorkerHeartbeatLoop(
  client: WorkerControlClient,
  transcript: WorkerTranscriptWriter,
  signal: AbortSignal,
  delivery: WorkerHeartbeatDelivery,
  phase: () => 'starting' | 'running',
  clock: WorkerClock = SYSTEM_WORKER_CLOCK
): Promise<void> {
  let failEvent!: (error: unknown) => void;
  const eventFailure = new Promise<never>((_resolve, reject) => {
    failEvent = reject;
  });
  eventFailure.catch(() => undefined);
  const failDelivery = (reason: unknown) => {
    delivery.failures.add(reason);
    failEvent(reason);
  };
  let preparation: Promise<boolean> | undefined;
  let nextSendAt = clock.now() + LIFECYCLE_DEFAULTS.workerHeartbeatIntervalMs;
  const setNextSend = () => {
    nextSendAt = clock.now() + LIFECYCLE_DEFAULTS.workerHeartbeatIntervalMs;
  };
  while (!signal.aborted) {
    try {
      const remaining = Math.max(0, nextSendAt - clock.now());
      const wait =
        clock === SYSTEM_WORKER_CLOCK
          ? delay(remaining, undefined, { signal })
          : clock.sleep(remaining, signal);
      await Promise.race([wait, eventFailure]);
      if (signal.aborted) return;
      // A coalesced tick can send while this timer sleeps. Use that send's new cadence.
      if (clock.now() < nextSendAt) continue;
      setNextSend();
      if (preparation) continue;
      const preparing = phase() === 'starting';
      const request = preparing
        ? client
            .recordHeartbeat(
              { message: 'Worker shim starting.', status: 'running' },
              delivery.signal
            )
            .then(() => true)
        : client[workerHeartbeatTick](delivery.signal, signal, setNextSend);
      if (preparing) preparation = request;
      delivery.requests.add(request);
      void request
        .then((accepted) => {
          if (accepted && !transcript.eventTranscriptSealed) {
            void transcript
              .writeAndAppendEvent({ data: { status: 'running' }, type: 'worker.heartbeat' })
              .catch(failDelivery);
          }
        }, failDelivery)
        .finally(() => {
          delivery.requests.delete(request);
          if (preparation === request) preparation = undefined;
        });
    } catch (error) {
      if (isSupervisorAbort(error, signal)) return;
      throw error;
    }
  }
}

/**
 * Records one accepted worker heartbeat and its durable transcript event.
 *
 * @param client Session-level worker-control coordinator.
 * @param transcript Shared worker transcript writer.
 * @param status Logical worker heartbeat status.
 * @param signal Supervisor cancellation signal.
 */
async function recordWorkerHeartbeat(
  client: WorkerControlClient,
  transcript: WorkerTranscriptWriter,
  status: 'running' | 'starting',
  signal: AbortSignal
): Promise<void> {
  await client.recordHeartbeat(
    {
      message: status === 'starting' ? 'Worker shim started.' : 'Worker shim running.',
      status,
    },
    signal
  );
  if (transcript.eventTranscriptSealed) {
    return;
  }
  await transcript.writeAndAppendEvent({
    data: { status },
    type: 'worker.heartbeat',
  });
}

/**
 * Returns whether a rejected operation was caused by the supervisor signal.
 *
 * @param error Rejected operation reason.
 * @param signal Supervisor cancellation signal.
 * @returns True only for cancellation owned by the supplied signal.
 */
function isSupervisorAbort(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    (error === signal.reason || (error instanceof Error && error.name === 'AbortError'))
  );
}
