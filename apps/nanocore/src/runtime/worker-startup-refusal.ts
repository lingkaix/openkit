import { type WorkerStartupFailure, WorkerStartupFailureSchema } from '@openkit/worker-protocol';

/** What a person can do about work that could not be prepared for a Worker. */
function adviceOf({ stage, reason, explanation }: WorkerStartupFailure): string {
  if (stage !== 'workspace_materialization') return '';
  switch (reason) {
    case 'retained_baseline_conflict':
      return ' The files that are kept for this work are from another commit than the one asked for. Start a new Task for this commit, or set the source back to the commit of the kept files.';
    case 'git_fetch_commit_unavailable':
      return ' The Git remote does not have the commit that was asked for. Publish it, or choose one that the remote has, and start a new Task.';
    case 'git_fetch_http_refused':
      return ` The Git remote answered with HTTP ${explanation?.httpStatus}. Ask an operator to check the network rules of the Sandbox and the access to the remote, and start a new Task.`;
    case 'git_fetch_tls_failed':
      return ' The Worker does not trust the certificate of the Git remote. Ask an operator to check the certificates of the Sandbox, and start a new Task.';
    case 'git_fetch_transport_failed':
      return ' The connection to the Git remote failed. This does not mean that the commit is missing there. Try again with a new Task.';
    default:
      return '';
  }
}

/**
 * Says why a Harness refused to start its Worker, as far as the refusal names a reason.
 *
 * @param refused What did not happen, as one sentence.
 * @param failure The part of the refusal that names the step and the reason.
 */
export function describeStartupRefusal(refused: string, failure: unknown): string {
  const { data } = WorkerStartupFailureSchema.safeParse(failure);
  return data ? `${refused} (${data.stage}: ${data.reason})${adviceOf(data)}` : refused;
}
