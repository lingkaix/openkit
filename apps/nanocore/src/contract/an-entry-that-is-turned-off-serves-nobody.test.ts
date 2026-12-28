// openkit-test-platform: posix
import type { SwitchableRoute } from '@openkit/protocol/operations';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeSwitchedOff, switchOf } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  neverInReplies,
  ok,
  openSession,
  type Person,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { configureSignIn, connection, registerClient } from '../test-support/mcp-sign-in.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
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
import { openOperator } from '../test-support/stored-credentials.js';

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
  readonly programKey: string;
  readonly task: WorkerTask;
  readonly worker: WorkerTurn;
}
interface Answer {
  readonly status: number;
  /** The words of a refusal, or nothing when the entry served the request. */
  readonly refusal: string;
}

const GROUPS = ['llm-gateway', 'thread', 'mcp', 'worker-mcp', 'channel'];
const QUESTION = { model: 'core', messages: [{ role: 'user', content: 'Which harbor?' }] };
let provider: ModelProvider;
let seed: WorkerSeed;
let administrator: Person;
let open: Deployment;
let closed: Deployment;
/** Starts one more copy of the seeded deployment in which these groups are turned off. */
let deploymentWithout: (...groups: readonly string[]) => Promise<Deployment>;

beforeAll(async () => {
  provider = await startModelProvider();
  provider.answer = () => ({ text: 'The north one.' });
  seed = await seedWorkers(provider);
  // What a person cannot make any more when the entries are off.
  const { dataRoot, owner: seeded, workspaceId } = seed.team;
  const before = await startCore({ dataRoot, mode: 'server' });
  await configureSignIn(
    before,
    await openOperator(before, await openSession(before, 'administrator')),
    WEB_ORIGIN
  );
  const owner = await openSession(before, 'owner');
  administrator = await openSession(before, 'administrator');
  const { token } = await issueToken(before, administrator, seeded, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
  });
  const { key: programKey } = ok(
    await before.call(
      'channel.connection-add',
      { name: 'Test', owner: { kind: 'user', id: owner.userId }, program: 'own', settings: {} },
      owner.session
    )
  );
  if (!programKey) throw new Error('Expected a key for the connection');
  neverInReplies(programKey, 'the key of a program');
  const thread = { workspaceId, name: 'Work', visibility: 'workspace' };
  const { id: threadId } = ok(await before.call('thread.create', thread, owner.session));
  await before.stop();

  deploymentWithout = async (...groups) => {
    const { core, host } = await openWorkers(seed, async (root) => {
      if (groups.length) await arrangeSwitchedOff(root, administrator.userId, ...groups);
    });
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner, threadId);
    return { core, host, owner, token, programKey, task, worker: await workerTurn(host, task) };
  };
  [open, closed] = await Promise.all([deploymentWithout(), deploymentWithout(...GROUPS)]);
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
  'POST /api/channels/program': [
    async ({ core, programKey }) =>
      readAnswer(
        await core.send('/api/channels/program', {
          headers: { ...json, authorization: `Bearer ${programKey}` },
          body: '{',
        })
      ),
    'route_group_unavailable',
  ],
  'GET /v1/models': [ask('/v1/models'), 'gateway_disabled'],
  'POST /v1/chat/completions': [ask('/v1/chat/completions', QUESTION), 'gateway_disabled'],
  'POST /v1/responses': [
    ask('/v1/responses', { model: 'core', input: 'Which harbor?' }),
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
  'GET /api/workspaces/:workspaceId/turn-outcomes': [
    (deployment) => ask(`/api/workspaces/${deployment.task.workspaceId}/turn-outcomes`)(deployment),
    'route_group_unavailable',
  ],
  'GET /.well-known/oauth-protected-resource': [
    ask('/.well-known/oauth-protected-resource'),
    'route_group_unavailable',
  ],
  'GET /.well-known/oauth-protected-resource/mcp': [
    ask('/.well-known/oauth-protected-resource/mcp'),
    'route_group_unavailable',
  ],
  'GET /.well-known/oauth-authorization-server': [
    ask('/.well-known/oauth-authorization-server'),
    'route_group_unavailable',
  ],
  'POST /api/oauth/register': [
    async ({ core }) => {
      const reply = await registerClient(core);
      // Registration succeeds with Created. Report the same successful use as the other entries.
      if (reply.status === 201) return { status: 200, refusal: '' };
      return { status: reply.status, refusal: reply.body.code };
    },
    'route_group_unavailable',
  ],
  'POST /api/oauth/token': [
    async ({ core, owner }) => {
      // An off entry cannot give out a code. Ask it to redeem one made while the entry is on.
      const from = core === closed.core ? open : { core, owner };
      const { issuer } = ok(
        await from.core.request('/.well-known/oauth-authorization-server', { method: 'GET' })
      );
      const caller = { ...from.owner.session, origin: issuer };
      const { offer, exchange } = await connection(from.core, caller);
      const { redirectTo } = ok(
        await from.core.call(
          'mcp.oauth-approve',
          {
            consentToken: offer.consentToken,
            resource: offer.resource,
            choice: {
              decision: 'approve',
              workspaceIds: [seed.team.workspaceId],
              access: 'read',
              expiresAt: offer.expiresAt,
            },
          },
          caller
        )
      );
      const reply = await exchange(core, redirectTo);
      return { status: reply.status, refusal: reply.status === 200 ? '' : reply.body.code };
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
  'POST /capabilities/mcp/:serverId': [
    async ({ worker }) => fromWorker(await worker.tools('openkit-work')),
    'route_group_unavailable',
  ],
} satisfies Record<SwitchableRoute, readonly [(from: Deployment) => Promise<Answer>, string]>;

describe('an entry that an administrator can turn off', () => {
  it('accepts only the connection key before reading a program request (A-COM-43)', async () => {
    const { core, owner, programKey, token } = open;
    const path = '/api/channels/program';
    const request = { headers: json, body: '{' };
    for (const caller of [
      {},
      owner.session,
      { authorization: `Bearer ${token}` },
      { authorization: `Bearer ${programKey}x` },
    ]) {
      const reply = await core.send(path, request, caller);
      expect(reply.status).toBe(401);
      await reply.body?.cancel();
    }
    const bearer = { authorization: `Bearer ${programKey}` };
    const answer = await core.request(path, request, bearer);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ id: null, error: { code: -32700 } });
    const large = await core.request(path, { ...request, body: 'é'.repeat(32_769) }, bearer);
    expect(large.status).toBe(200);
    expect(large.body).toMatchObject({ id: null, error: { code: -32600 } });
    expect((await core.call('channel.list', {}, bearer)).status).toBe(401);
  });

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

/** An earlier version of Core stored a switch of these groups too, and turned nothing off for it. */
const NOT_OFFERED = ['worker-control', 'nanohost'];

describe('a stored switch of a group that Core cannot turn off', () => {
  it('turns nothing off', async () => {
    const stored = await deploymentWithout(...NOT_OFFERED);
    const { core, host, owner, task, worker } = stored;
    for (const [entry, [use]] of Object.entries(ENTRIES))
      expect([entry, await use(stored)]).toEqual([entry, { status: 200, refusal: '' }]);
    await worker.finish();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  });

  it('does not block another change of the Policy, and an administrator can remove it', async () => {
    const core = await coreWithStoredSwitches();
    const added = switchOf(administrator.userId, 'thread');
    await change(core, (statements) => [...statements, added]);
    expect(await switchedOff(core)).toEqual([...NOT_OFFERED, 'thread']);
    for (const [index, group] of NOT_OFFERED.entries()) {
      await change(core, (statements) => statements.filter((one) => groupOf(one) !== group));
      expect(await switchedOff(core)).toEqual([...NOT_OFFERED.slice(index + 1), 'thread']);
    }
  });

  it.each(NOT_OFFERED)('is not changed by a new version of it: %s', async (group) => {
    const core = await coreWithStoredSwitches();
    const refusal = await refusalOf(core, (statements) =>
      statements.map((one) => (groupOf(one) === group ? { ...one, state: 'inactive' } : one))
    );
    const { id } = switchOf(administrator.userId, group);
    for (const told of ['policy_switch_not_offered', group, id]) expect(refusal).toContain(told);
    expect(await switchedOff(core)).toEqual(NOT_OFFERED);
  });
});

const RETIRED_TO_CHANNEL = ['discord', 'notification'] as const;

describe('a stored switch of a retired group closing channel', () => {
  it.each(RETIRED_TO_CHANNEL)(
    'stays readable and shown, keeps other entries open, refuses edits, and can be removed: %s',
    async (group) => {
      const root = await copyRoot(seed.team.dataRoot);
      await arrangeSwitchedOff(root, administrator.userId, group);
      const core = await startCore({ dataRoot: root, mode: 'server', identified: true });
      expect(await switchedOff(core)).toEqual([group]);

      // Adding an unrelated switch keeps the stored retired switch intact.
      const added = switchOf(administrator.userId, 'thread');
      await change(core, (statements) => [...statements, added]);
      expect(await switchedOff(core)).toEqual([group, 'thread']);

      // Modifying the retired switch is refused.
      const editRefusal = await refusalOf(core, (statements) =>
        statements.map((one) => (groupOf(one) === group ? { ...one, state: 'inactive' } : one))
      );
      const { id } = switchOf(administrator.userId, group);
      for (const told of ['policy_switch_not_offered', group, id])
        expect(editRefusal).toContain(told);

      // Removing the retired switch succeeds.
      await change(core, (statements) => statements.filter((one) => groupOf(one) !== group));
      expect(await switchedOff(core)).toEqual(['thread']);
    }
  );
});

describe('a new switch', () => {
  it.each<[group: string, told: string[]]>([
    ...NOT_OFFERED.map((group): [string, string[]] => [
      group,
      ['policy_switch_not_offered', group, 'night-rest'],
    ]),
    ...RETIRED_TO_CHANNEL.map((group): [string, string[]] => [
      group,
      ['policy_switch_not_offered', group, 'night-rest'],
    ]),
    ['no-such-group', ['configuration_request_rejected']],
  ])('is refused for the group %s, which Core cannot turn off', async (group, told) => {
    const { core } = open;
    const added = { ...switchOf(administrator.userId, group), id: 'night-rest' };
    const refusal = await refusalOf(core, (statements) => [...statements, added]);
    for (const word of told) expect(refusal).toContain(word);
    expect(await switchedOff(core)).toEqual([]);
  });
});

/** A statement of the Policy, as an administrator reads it. */
interface Statement {
  readonly id: string;
  readonly scope: {
    readonly resources: readonly { readonly container?: { kind: string; id: string } }[];
  };
}
type Revision = (statements: readonly Statement[]) => readonly object[];

/** The group that a statement turns off, or nothing when it is no switch. */
function groupOf({ scope }: Statement): string | undefined {
  const [resource] = scope.resources;
  return resource?.container?.kind === 'route-group-switch' ? resource.container.id : undefined;
}

/** Prepares a change of the Policy with the steps of an administrator. */
const propose = (core: Core, revise: Revision) =>
  proposePolicy(core, provider, administrator, (document) => ({
    ...document,
    statements: revise(document.statements),
  }));

async function change(core: Core, revise: Revision): Promise<void> {
  const { session } = administrator;
  const proposal = await propose(core, revise);
  ok(await core.call('administration.configuration-apply', proposal, session));
}

/** What an administrator is told when Core prepares no candidate for a change. */
async function refusalOf(core: Core, revise: Revision): Promise<string> {
  const outcome = await propose(core, revise).catch((error: Error) => error);
  if (!(outcome instanceof Error)) throw new Error('Core prepared a candidate for this change.');
  return outcome.message;
}

/** The groups for which the Policy file has a switch. */
async function switchedOff(core: Core): Promise<string[]> {
  const { session } = administrator;
  const { content } = ok(await core.call('runtime.file-read', { id: 'server.jsonc' }, session));
  const statements: Statement[] = JSON.parse(content).policy?.mediation?.statements ?? [];
  return statements.flatMap((statement) => groupOf(statement) ?? []);
}

/** A running Core whose Policy still has the switches of the earlier version. */
async function coreWithStoredSwitches(): Promise<Core> {
  const root = await copyRoot(seed.team.dataRoot);
  await arrangeSwitchedOff(root, administrator.userId, ...NOT_OFFERED);
  return startCore({ dataRoot: root, mode: 'server', identified: true });
}
