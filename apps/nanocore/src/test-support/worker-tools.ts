import { expect } from 'vitest';
import { arrangeToolRestriction } from './conversation-policy.js';
import { copyRoot, ok } from './core-process.js';
import {
  accepted,
  openWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from './outside-host.js';

/** The Tool with which a Worker hands in a finished file. */
export const SUBMIT = 'work_artifact_submit';

/** A Worker that runs until the test ends it, and the files that it has written. */
export async function runWorker(from: WorkerSeed) {
  const { workspaceId, owner } = from.team;
  const { core, host } = await openWorkers(from);
  const files = new Map<string, Buffer>();
  host.exported = (path, turn) =>
    path.includes('/outputs/')
      ? (files.get(path.slice(path.indexOf('/outputs/') + '/outputs/'.length)) ?? null)
      : turn.transcript(path);
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  const worker = await workerTurn(host, task);
  const read = async (operation: string, input: object = {}) =>
    ok(await core.call(operation, { workspaceId, ...input }, owner.session));
  return { core, host, files, task, worker, owner, read, workspaceId };
}

/** What the agent gets: the structured result of the Tool, also when it is a refusal. */
export async function useTool(
  worker: WorkerTurn,
  name: string,
  input: Record<string, unknown>,
  protocolId?: string | number
) {
  const reply = await worker.tool('openkit-work', name, input, protocolId);
  accepted(reply);
  const { content, structuredContent } = JSON.parse(reply.text).result;
  // An agent that reads only text gets the same facts.
  expect(JSON.parse(content[0].text)).toEqual(structuredContent);
  return structuredContent;
}

/** A seed whose Policy restricts one Tool, of OpenKit itself by default, for the owner of the Workspace. */
export async function restrictTool(
  seed: WorkerSeed,
  toolName: string,
  effect: 'prohibit' | 'require_approval',
  serverId = 'openkit-work'
): Promise<WorkerSeed> {
  const { administrator, owner, workspaceId } = seed.team;
  const dataRoot = await copyRoot(seed.team.dataRoot);
  await arrangeToolRestriction(dataRoot, administrator.userId, {
    serverId,
    toolName,
    effect,
    workspaceId,
    userId: owner.userId,
  });
  return { ...seed, team: { ...seed.team, dataRoot } };
}

/** The arguments that hand in the report of a Worker. */
export const reportOf = (worker: WorkerTurn, over: Record<string, unknown> = {}) => ({
  requestId: 'report',
  path: `/openkit/sessions/${worker.lineage.launchId}/outputs/report.md`,
  kind: 'report',
  title: 'Report',
  mediaType: 'text/markdown',
  ...over,
});
