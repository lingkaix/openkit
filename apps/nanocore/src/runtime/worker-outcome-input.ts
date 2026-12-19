import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { isRecord } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { RELEASE_ADAPTER_KINDS } from '@openkit/worker-protocol';

/** Login goes directly to the harness and cannot supply the active inference observation. */
export function supportsWorkerInputReadBack(
  pkg: Pick<AgentEnvironmentPackage, 'llm' | 'control'>
): boolean {
  return (
    pkg.llm.mode === 'gateway' &&
    RELEASE_ADAPTER_KINDS.some((kind) => kind === pkg.control.adapter.targetRuntime)
  );
}

export function workerSubmissionSuffix(attemptId: string): string {
  return `\n\nOpenKit submission ${sha256Hex(attemptId)}`;
}

/** Keep the exact original member order in both the sender and admission check. */
export function workerOutcomeInput(
  triggerInput: string,
  members: readonly { text: string }[]
): string {
  return JSON.stringify({
    triggerInput,
    pendingOutcomes: members.map(({ text }) => JSON.parse(text)),
  });
}

export function workerOutcomeDigest(
  pkg: AgentEnvironmentPackage,
  attemptId: string,
  members: readonly { text: string }[]
): string | null {
  const openkit = pkg.extensions?.openkit;
  const rendered = isRecord(openkit) && openkit.turnInput;
  if (
    !supportsWorkerInputReadBack(pkg) ||
    typeof rendered !== 'string' ||
    !rendered.endsWith(workerSubmissionSuffix(attemptId))
  )
    return null;
  const firstLine = rendered.split('\n', 1)[0]!;
  const body: unknown = JSON.parse(firstLine);
  if (
    !isRecord(body) ||
    typeof body.triggerInput !== 'string' ||
    workerOutcomeInput(body.triggerInput, members) !== firstLine
  )
    return null;
  return `sha256:${sha256Hex(rendered)}`;
}
