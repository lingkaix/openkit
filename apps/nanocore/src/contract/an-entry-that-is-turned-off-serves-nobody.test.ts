// openkit-test-platform: posix
import type { SwitchableRoute } from '@openkit/protocol/operations';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeSwitchedOff } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  startCore,
} from '../test-support/core-process.js';
import { DiscordSender } from '../test-support/discord-sender.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import {
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';

/*
 * An administrator can turn a group of entries off for the whole server. Then nobody gets anything
 * through them, and the work of a Worker still comes to its end
 * (legacy:docs/specs/20261109-runtime_security.md, Route-Group Switches).
 */

/** One deployment in which a Worker runs, and what each entry needs to be asked properly. */
interface Deployment {
  readonly core: Core;
  readonly host: OutsideHost;
  readonly owner: Person;
  readonly token: string;
  readonly task: WorkerTask;
  readonly worker: WorkerTurn;
}
interface Answer {
  readonly status: number;
  /** The words of a refusal, or nothing when the entry served the request. */
  readonly refusal: string;
}

const GROUPS = ['llm-gateway', 'thread', 'mcp', 'discord', 'worker-mcp'];
const QUESTION = { model: 'smart', messages: [{ role: 'user', content: 'Which harbor?' }] };
const discord = new DiscordSender();
let provider: ModelProvider;
let open: Deployment;
let closed: Deployment;

beforeAll(async () => {
  provider = await startModelProvider();
  provider.answer = () => ({ text: 'The north one.' });
  const seed = await seedWorkers(provider);
  await discord.configure(seed.team.dataRoot);
  // What a person cannot make any more when the entries are off.
  const { administrator, dataRoot, owner: seeded, workspaceId } = seed.team;
  const before = await startCore({ dataRoot, mode: 'server' });
  const owner = await openSession(before, 'owner');
  const { token } = await issueToken(before, await openSession(before, 'administrator'), seeded, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
  });
  const thread = { workspaceId, name: 'Work', visibility: 'workspace' };
  const { id: threadId } = ok(await before.call('thread.create', thread, owner.session));
  await before.stop();
  const switched = await copyRoot(dataRoot);
  await arrangeSwitchedOff(switched, administrator.userId, ...GROUPS);

  const run = async (from: WorkerSeed): Promise<Deployment> => {
    const { core, host } = await openWorkers(from);
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner, threadId);
    return { core, host, owner, token, task, worker: await workerTurn(host, task) };
  };
  [open, closed] = await Promise.all([
    run(seed),
    run({ ...seed, team: { ...seed.team, dataRoot: switched } }),
  ]);
});

afterAll(async () => {
  await Promise.all([open, closed].map((deployment) => deployment?.host.disconnect()));
  await disposeCores();
  await provider?.close();
});

async function readAnswer(response: Response): Promise<Answer> {
  if (response.ok) {
    await response.body?.cancel();
    return { status: response.status, refusal: '' };
  }
  return { status: response.status, refusal: await response.text() };
}
const json = { 'content-type': 'application/json' };
const ask =
  (path: string, body?: object) =>
  async ({ core, owner }: Deployment) =>
    readAnswer(
      await core.send(
        path,
        body ? { headers: json, body: JSON.stringify(body) } : { method: 'GET' },
        owner.session
      )
    );
const fromWorker = ({ status, text }: { status: number; text: string }): Answer => ({
  status,
  refusal: status === 200 ? '' : text,
});

/** How somebody uses each entry that an administrator can turn off, and the words of its refusal. */
const ENTRIES = {
  'GET /v1/models': [ask('/v1/models'), 'gateway_disabled'],
  'POST /v1/chat/completions': [ask('/v1/chat/completions', QUESTION), 'gateway_disabled'],
  'POST /v1/responses': [
    ask('/v1/responses', { model: 'smart', input: 'Which harbor?' }),
    'gateway_disabled',
  ],
  'POST /inference/v1/chat/completions': [
    async ({ worker }) => fromWorker(await worker.infer('Which harbor?')),
    'worker_inference_unavailable',
  ],
  'POST /inference/v1/responses': [
    async ({ worker }) => fromWorker(await worker.inferResponse('Which harbor?')),
    'worker_inference_unavailable',
  ],
  'GET /api/workspaces/:workspaceId/threads/:threadId/events': [
    async (deployment) => {
      const { workspaceId, threadId, turnId } = deployment.task;
      const path = `/api/workspaces/${workspaceId}/threads/${threadId}/events`;
      return ask(`${path}?turnId=${turnId}&since=0`)(deployment);
    },
    'route_group_unavailable',
  ],
  'POST /mcp': [
    async ({ core, token }) =>
      readAnswer(
        await core.send(
          '/mcp',
          {
            headers: { ...json, accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          },
          { authorization: `Bearer ${token}` }
        )
      ),
    'route_group_unavailable',
  ],
  'POST /api/channels/discord/interactions': [
    async ({ core }) => {
      const command = discord.command('5001', 'pair', { challenge: 'unknown' });
      const { status, body } = await discord.deliver(core, command);
      return { status, refusal: status === 200 ? '' : JSON.stringify(body) };
    },
    'route_group_unavailable',
  ],
  'POST /capabilities/mcp/:serverId': [
    async ({ worker }) => fromWorker(await worker.tools('openkit-work')),
    'route_group_unavailable',
  ],
} satisfies Record<SwitchableRoute, readonly [(from: Deployment) => Promise<Answer>, string]>;

describe('an entry that an administrator can turn off', () => {
  it.each(Object.entries(ENTRIES))(
    '%s serves while it is on, and refuses everybody while it is off',
    async (_, [use, code]) => {
      expect(await use(open)).toEqual({ status: 200, refusal: '' });
      const contacts = provider.requests.length;
      const { status, refusal } = await use(closed);
      expect([status, refusal]).toEqual([403, expect.stringContaining(code)]);
      // A refused question reaches no model.
      expect(provider.requests.length).toBe(contacts);
    }
  );
});

describe('a Worker whose entries are turned off', () => {
  it('still ends its work, and the person gets the result', async () => {
    const { core, host, owner, task, worker } = closed;
    worker.say('The harbor is chosen.');
    await worker.finish();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  });
});
