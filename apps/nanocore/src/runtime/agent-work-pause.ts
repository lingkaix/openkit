import { OperationError, TurnStartValidationError } from '../operation-error.js';

const AGENT_WORK_PAUSED = {
  code: 'agent_work_paused',
  message: 'Work is paused by an administrator. Not sent. Send again when it resumes.',
  status: 409,
} as const;

/** E1 containment refuses new execution; absent authored configuration preserves ordinary admission. */
export function assertAgentWorkNotPaused(paused: boolean | undefined): void {
  if (paused)
    throw new TurnStartValidationError(
      AGENT_WORK_PAUSED.code,
      AGENT_WORK_PAUSED.message,
      AGENT_WORK_PAUSED.status
    );
}

/** Same pause refusal projected directly as an OperationError for App API operation owners. */
export function requireAgentWorkNotPaused(paused: boolean | undefined): void {
  if (paused)
    throw new OperationError(
      AGENT_WORK_PAUSED.code,
      AGENT_WORK_PAUSED.message,
      AGENT_WORK_PAUSED.status
    );
}
