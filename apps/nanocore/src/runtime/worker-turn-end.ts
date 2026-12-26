import { listCapabilityCallsOffMain } from '../capability/gateway-storage.js';
import type { TurnEnding } from '../history/history-turns.js';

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
  /** Whether the last model call of the Worker failed because its route cannot do what was asked. */
  readonly lacksGatewayFeature: boolean;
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
  lacksGatewayFeature,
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
  if (lacksGatewayFeature) return end('failed', UNSUPPORTED_GATEWAY_FEATURE);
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

/**
 * Whether the last model call of a Worker says why the work could not be done: the model route cannot do
 * what was asked. A read that fails keeps the ordinary endings.
 */
export async function lacksGatewayFeature(
  dataRoot: string,
  worker: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
  }
): Promise<boolean> {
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
  return last?.status === 'failed' && last.errorCode === 'unsupported_gateway_feature';
}
