import { listCapabilityCallsOffMain } from '../capability/usage-ledger.js';
import type { TurnEnding } from '../history/history-turns.js';
import { providerProblem } from '../turns/turn-error-presentation.js';

/*
 * How a Turn ends whose Worker reported its end. The Core that started the Worker and a Core that started
 * later decide it here, from the same facts, so the same facts give the same end.
 */

/** Why something of the work is missing. */
export interface TurnProblem {
  readonly code: string;
  readonly message: string;
}

/**
 * The end of a Turn whose Worker had a credential that was withdrawn. The Turn can end before its Host
 * proves the end of the Sandbox, so it says what OpenKit asked for. The withdrawal answers with the proof.
 */
export const CREDENTIAL_WITHDRAWN = {
  code: 'credential_withdrawn',
  message: 'A credential of the Worker was withdrawn, so OpenKit asked the Worker to stop.',
} as const;

/*
 * The end of a Turn whose Worker's last model call failed because the model route cannot do what
 * was asked. The person reads only the fixed category and what to do, never request or provider
 * text, so that the same failure is not repeated.
 */
const UNSUPPORTED_GATEWAY_FEATURE = {
  code: 'unsupported_gateway_feature',
  message:
    'The Gateway cannot preserve the requested features for the selected model route. Choose a compatible model route and start a new Task in the same Thread to continue its native conversation. If you need a fresh native conversation, start the Task in a new Thread.',
} as const;

export interface ReportedTurnFacts {
  readonly report: { readonly status: string; readonly stopReason: string };
  /** Whether a person asked the Turn to stop. */
  readonly isStopped: boolean;
  /** Why the Worker had to stop because of a credential that it had. */
  readonly credentialEnd: TurnProblem | null;
  /** The reason for a failure of this Worker's last model call, if known. */
  readonly gatewayProblem: TurnProblem | null;
  /** Why the answer of the Worker is not here, or not whole. */
  readonly answerProblem: TurnProblem | null;
  /** Why the files that the Worker changed are not in the Workspace. */
  readonly filesProblem: TurnProblem | null;
}

/**
 * Decides how the Turn ends. A decision to stop comes first. A Turn completes only with its answer and
 * its files, and every other end also names what is missing.
 */
export function endOfReportedTurn({
  report,
  isStopped,
  credentialEnd,
  gatewayProblem,
  answerProblem,
  filesProblem,
}: ReportedTurnFacts): Pick<TurnEnding, 'error'> & {
  readonly outcome: 'completed' | 'failed' | 'interrupted';
} {
  const missing = [answerProblem, filesProblem].filter((problem) => problem !== null);
  const end = (outcome: 'failed' | 'interrupted', error: TurnProblem) => ({
    outcome,
    error: {
      code: error.code,
      message: [error, ...missing.filter((problem) => problem !== error)]
        .map(({ message }) => message)
        .join(' '),
    },
  });
  const wasInterrupted = report.status === 'cancelled' || report.status === 'interrupted';
  if (credentialEnd && (isStopped || wasInterrupted)) return end('interrupted', credentialEnd);
  if (isStopped)
    return end('interrupted', {
      code: 'turn_interrupted',
      message: 'Turn was interrupted by request.',
    });
  if (answerProblem) return end('failed', answerProblem);
  if (report.status === 'completed')
    return filesProblem ? end('failed', filesProblem) : { outcome: 'completed', error: null };
  if (
    gatewayProblem &&
    (!wasInterrupted || gatewayProblem.code === UNSUPPORTED_GATEWAY_FEATURE.code)
  )
    return end('failed', gatewayProblem);
  if (wasInterrupted)
    return end('interrupted', {
      code: 'turn_interrupted',
      message: 'Turn was interrupted by request.',
    });
  return end('failed', {
    code: 'worker_turn_failed',
    message: `Worker ended with status ${report.status} (${report.stopReason}).`,
  });
}

/** Only this launch's last model call can explain the failure. A failed read keeps the ordinary ending. */
export async function gatewayProblem(
  dataRoot: string,
  worker: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
  }
): Promise<TurnProblem | null> {
  const { workspaceId, threadId, turnId, launchId, packageSnapshotId } = worker;
  const calls = await listCapabilityCallsOffMain(
    { scope: 'workspace', dataRoot, workspaceId },
    { threadId, turnId, family: 'llm' }
  ).catch(() => []);
  const last = calls.findLast(
    (call) =>
      call.serviceRef === 'worker-inference-gateway' &&
      call.launchId === launchId &&
      call.packageSnapshotId === packageSnapshotId
  );
  if (last?.status !== 'failed') return null;
  return last.errorCode === 'unsupported_gateway_feature'
    ? UNSUPPORTED_GATEWAY_FEATURE
    : providerProblem(last.errorCode);
}
