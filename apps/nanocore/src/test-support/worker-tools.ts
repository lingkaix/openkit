import { afterEach, beforeAll, beforeEach, expect } from 'vitest';
import { arrangeToolRestriction } from './conversation-policy.js';
import { copyRoot, ok, type Person } from './core-process.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  type OutsideHost,
  openWorkers,
  startTask,
  type WorkerScript,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from './outside-host.js';

/** The Tool with which a Worker hands in a finished file. */
export const SUBMIT = 'work_artifact_submit';

type Opened = Awaited<ReturnType<typeof openWorkers>>;

/**
 * A Worker that runs until the test ends it, and the files that it has written.
 *
 * @param opened The running deployment in which it works; without it, a copy of the seed starts.
 * @param script What this Worker does, and each later one until the case says something else.
 */
export async function runWorker(
  from: WorkerSeed,
  opened?: Opened,
  script: WorkerScript = (turn) => turn.start()
) {
  const { workspaceId, owner } = from.team;
  const { core, host } = opened ?? (await openWorkers(from));
  const files = new Map<string, Buffer>();
  host.exported = (path, turn) =>
    path.includes('/outputs/')
      ? (files.get(path.slice(path.indexOf('/outputs/') + '/outputs/'.length)) ?? null)
      : turn.transcript(path);
  host.worker = script;
  const task = await startTask(core, workspaceId, owner);
  const worker = await workerTurn(host, task);
  const read = async (operation: string, input: object = {}) =>
    ok(await core.call(operation, { workspaceId, ...input }, owner.session));
  return { core, host, files, task, worker, owner, read, workspaceId };
}

/**
 * One Core with one Host for the cases of a group. Each case works in Threads of its own, and finds the
 * Host as it was at first. A case that starts Core again, changes the Policy, the configuration or the
 * size of the Host, or counts something for the whole deployment opens its own.
 *
 * @param open How the deployment starts, when it needs more than the seed.
 * @returns `opened` gives the deployment, and `run` a Worker in a new Thread that ends with its case. A
 * case that starts a Turn by itself names it to `endWithCase`, so that it ends also when the case fails.
 */
export function sharedWorkers(
  from: () => WorkerSeed | Promise<WorkerSeed>,
  open: (seed: WorkerSeed) => Promise<Opened> = openWorkers
) {
  let seed: WorkerSeed;
  let opened: Opened;
  let atFirst: Partial<OutsideHost>;
  let given: { task: WorkerTask; owner: Person }[] = [];
  /** The Threads of earlier cases. A Turn that Core still starts there ends at once. */
  const over = new Set<string>();
  const script: WorkerScript = (turn) =>
    over.has(turn.lineage.threadId) ? completeTurn(turn) : turn.start();
  beforeAll(async () => {
    seed = await from();
    opened = await open(seed);
    const { answer, collected, conversesAtStart, creates, exported, image, worker } = opened.host;
    const { beforeChecks } = opened.host;
    atFirst = {
      answer,
      collected,
      conversesAtStart,
      creates,
      exported,
      image,
      worker,
      beforeChecks,
    };
  });
  beforeEach(() => {
    const { host } = opened;
    Object.assign(host, atFirst);
    host.turns.length = 0;
    host.commands.length = 0;
    host.checks.length = 0;
  });
  afterEach(async () => {
    const { core, host } = opened;
    const ending = given;
    given = [];
    const threads = new Set(ending.map(({ task }) => task.threadId));
    for (const threadId of threads) over.add(threadId);
    const stillRuns = ({ lineage, sent }: WorkerTurn) =>
      threads.has(lineage.threadId) && !sent.some(({ path }) => path === 'final-status');
    let failure: unknown;
    try {
      // Core refuses the end of a Turn that the case stopped, and `endOfTask` tells whether it is over.
      for (const turn of host.turns.filter(stillRuns)) {
        const ended = turn.finish();
        // A Turn ends once. A Worker that was about to end it by itself gets the same answer.
        turn.finish = () => ended;
        await ended;
      }
      for (const { task, owner } of ending) await endOfTask(core, host, task, owner);
    } finally {
      // The next case judges the Host by what happens in it, not by what this case left.
      failure = host.failure;
      host.failure = undefined;
    }
    expect(failure).toBeUndefined();
  });
  return {
    opened: () => opened,
    endWithCase: (task: WorkerTask, owner: Person) => void given.push({ task, owner }),
    run: async () => {
      const running = await runWorker(seed, opened, script);
      given.push(running);
      return running;
    },
  };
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
