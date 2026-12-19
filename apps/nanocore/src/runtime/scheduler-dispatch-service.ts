import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { subscribeSchedulerCapacityWake } from './scheduler-capacity-wake.js';
import {
  type RunSchedulerDispatchLoopInput,
  runSchedulerDispatchLoop,
  type SchedulerDispatchLoopResult,
} from './scheduler-dispatch-loop.js';

type RuntimeConfigDispatchInput =
  | 'agentManifests'
  | 'configVersion'
  | 'gatewayConfig'
  | 'providerRegistry'
  | 'userConfigs'
  | 'workspaceConfigs'
  | 'workspaceDataSourceCatalogs'
  | 'workspaceMcpServerCatalogs';

/** Timer hooks used by the dispatch retry service. */
export interface SchedulerDispatchRetryTimerHooks {
  /** Schedules repeated dispatch retries. */
  readonly setInterval?: (callback: () => void, intervalMs: number) => unknown;
  /** Clears the scheduled dispatch retry handle. */
  readonly clearInterval?: (handle: unknown) => void;
}

/** Input used to start the dispatch retry service. */
export interface StartSchedulerDispatchRetryServiceInput
  extends Omit<RunSchedulerDispatchLoopInput, RuntimeConfigDispatchInput>,
    SchedulerDispatchRetryTimerHooks {
  /** Repeated dispatch retry interval. */
  readonly intervalMs: number;
  /** Reads one current runtime config snapshot for each retry iteration. */
  readonly runtimeConfigSnapshot: () => RuntimeConfigSnapshot;
  /** Optional error sink. */
  readonly onError?: (error: unknown) => void;
}

/** Running dispatch retry service handle. */
export interface SchedulerDispatchRetryService {
  /** Runs one dispatch retry iteration immediately. */
  readonly runOnce: () => Promise<SchedulerDispatchLoopResult | null>;
  /** Stops future scheduled dispatch retries. */
  readonly stop: () => void;
}

/**
 * Starts periodic scheduler dispatch retry for queued admissions.
 *
 * @param input Service dependencies and timer hooks.
 * @returns Service handle.
 */
export function startSchedulerDispatchRetryService(
  input: StartSchedulerDispatchRetryServiceInput
): SchedulerDispatchRetryService {
  if (input.intervalMs <= 0) {
    throw new Error('Scheduler dispatch retry interval must be positive.');
  }

  let stopped = false;
  let activeRuns = 0;
  let wakeAfterActiveRun = false;
  const runOnce = async (): Promise<SchedulerDispatchLoopResult | null> => {
    if (stopped) {
      return null;
    }

    activeRuns += 1;
    try {
      const snapshot = input.runtimeConfigSnapshot();
      return await runSchedulerDispatchLoop({
        ...input,
        agentWorkPaused: () =>
          input.runtimeConfigSnapshot().openKitConfig.security?.pauseAgentWork === true,
        agentManifests: snapshot.agentManifests,
        configVersion: snapshot.version,
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        userConfigs: snapshot.userConfigs,
        workspaceConfigs: snapshot.workspaceConfigs,
        workspaceDataSourceCatalogs: snapshot.workspaceDataSourceCatalogs,
        workspaceMcpServerCatalogs: snapshot.workspaceMcpServerCatalogs,
      });
    } catch (error) {
      input.onError?.(error);
      return null;
    } finally {
      activeRuns -= 1;
      if (activeRuns === 0 && wakeAfterActiveRun) {
        wakeAfterActiveRun = false;
        void runOnce();
      }
    }
  };
  const setTimer = input.setInterval ?? setInterval;
  const clearTimer =
    input.clearInterval ??
    ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));

  let wakeScheduled = false;
  const unsubscribe = subscribeSchedulerCapacityWake(input.coreDb.dataRoot, () => {
    if (wakeScheduled || stopped) return;
    wakeScheduled = true;
    queueMicrotask(() => {
      wakeScheduled = false;
      if (activeRuns > 0) wakeAfterActiveRun = true;
      else void runOnce();
    });
  });
  void runOnce();
  const timer = setTimer(() => {
    void runOnce();
  }, input.intervalMs);

  return {
    runOnce,
    stop: () => {
      if (stopped) {
        return;
      }

      stopped = true;
      unsubscribe();
      clearTimer(timer);
    },
  };
}
