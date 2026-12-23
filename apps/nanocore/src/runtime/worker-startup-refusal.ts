import {
  type GitFailureExplanation,
  type WorkerStartupFailure,
  WorkerStartupFailureSchema,
} from '@openkit/worker-protocol';
import { OperationError } from '../operation-error.js';

/** What a person can do about work that could not be prepared for a Worker. */
function adviceOf({ stage, reason, explanation }: WorkerStartupFailure): string {
  if (stage !== 'workspace_materialization') return '';
  switch (reason) {
    case 'retained_baseline_conflict':
      return ' The files that are kept for this work are from another commit than the one asked for. Start a new Task for this commit, or set the source back to the commit of the kept files.';
    case 'git_fetch_commit_unavailable':
      return ' The Git remote does not have the commit that was asked for. Publish it, or choose one that the remote has, and start a new Task.';
    case 'git_fetch_http_refused':
      return ` Git got HTTP ${explanation?.httpStatus}. Who refused is not known: it can be the network rules of the Sandbox or the Git remote. Ask an operator to look at both, and start a new Task.`;
    case 'git_fetch_tls_failed':
      return ' The Worker did not trust the certificate that Git got. Ask an operator to check the certificates of the Sandbox, and start a new Task.';
    case 'git_fetch_transport_failed':
      return ' Git got no complete answer. This does not mean that the commit is missing at the remote. Try again with a new Task.';
    default:
      return '';
  }
}

/** A Harness refused before its Worker ran. It keeps what the Worker saw when its fetch failed. */
export class WorkerStartRefusedError extends OperationError {
  readonly explanation: GitFailureExplanation | undefined;

  /**
   * @param refused What did not happen, as one sentence.
   * @param failure The part of the refusal that names the step and the reason, when it has one.
   */
  constructor(code: string, refused: string, failure: unknown) {
    const { data } = WorkerStartupFailureSchema.safeParse(failure);
    super(
      code,
      data ? `${refused} (${data.stage}: ${data.reason})${adviceOf(data)}` : refused,
      409
    );
    this.explanation = data?.explanation;
  }
}
