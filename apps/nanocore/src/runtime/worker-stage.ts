/**
 * App-local worker turn stages used by checkpoint and recovery flows.
 */
export const WORKER_TURN_STAGES = [
  'preparing',
  'running_worker',
  'completed',
  'failed',
  'aborted',
] as const;

/**
 * App-local worker turn stage.
 */
export type WorkerTurnStage = (typeof WORKER_TURN_STAGES)[number];

/**
 * Terminal worker turn stages.
 */
export type TerminalWorkerTurnStage = Extract<WorkerTurnStage, 'completed' | 'failed' | 'aborted'>;

/**
 * Checks whether a worker turn stage is terminal.
 *
 * @param stage Worker turn stage to inspect.
 * @returns True when the stage cannot transition further.
 */
export function isTerminalWorkerTurnStage(
  stage: WorkerTurnStage
): stage is TerminalWorkerTurnStage {
  return stage === 'completed' || stage === 'failed' || stage === 'aborted';
}
