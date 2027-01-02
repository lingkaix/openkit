// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  administer,
  type ModelStep,
  renameProvider,
} from '../test-support/administration-conversation.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';

/*
 * A Worker could not fetch its repository, because the network rules of its Agent do not reach it. The
 * administration conversation prepares the one change that this failure needs. A person confirms it, or
 * a finite permission in the Server Policy does (legacy:docs/specs/20260704-chat_mode_assistant.md,
 * Worker Git Read Repair).
 */

const REPOSITORY = 'https://github.com/example/widgets.git';
const GRANT = 'github-git-read';
const gitRead = (path: string) => [
  { method: 'GET', path: `${path}/info/refs*` },
  { method: 'POST', path: `${path}/git-upload-pack` },
];
/** The grant also serves the repository of another Workspace, and one more read. No repair may touch them. */
const OTHER_READ = { method: 'GET', path: '/example/widgets/releases' };
const OTHERS = [...gitRead('/example/gadgets.git'), OTHER_READ];
/** The rule for this repository does not match the request that Git makes. */
const BEFORE = [{ method: 'GET', path: '/example/widgets.git/info/refs' }, ...OTHERS];
const AFTER = [...gitRead('/example/widgets.git'), ...OTHERS];
const AGENT_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'agent',
  instanceId: WORKER_AGENT,
};
const PROVIDER_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'provider',
  instanceId: 'provider_stand_in',
};

let provider: ModelProvider;
let seed: WorkerSeed;
let administrator: Person;

type NetworkRule = { readonly method: string; readonly path: string };
type NetworkGrant = { readonly id: string; readonly rules: readonly NetworkRule[] };

async function agentDocument(core: Core) {
  const current = await readStandingConfig(core, administrator.session, AGENT_KEY);
  if (!current.currentRevisionId || !current.document) {
    throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
  }
  return current;
}

/** Independently derives the expected post-repair Git read rules from the pre-dispatch grant snapshot. */
function expectedRepairedRules(beforeDocument: Record<string, unknown>): NetworkRule[] {
  const sandbox = beforeDocument.sandbox as { network: readonly NetworkGrant[] };
  const prior = sandbox.network.find(({ id }) => id === GRANT);
  if (!prior) throw new Error(`Expected grant ${GRANT} in Agent configuration.`);
  const surviving = prior.rules.filter(
    (rule) => !(rule.method === 'GET' && rule.path === '/example/widgets.git/info/refs')
  );
  return [
    { method: 'GET', path: '/example/widgets.git/info/refs*' },
    { method: 'POST', path: '/example/widgets.git/git-upload-pack' },
    ...surviving.map((rule) => ({ ...rule })),
  ];
}

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, workspaceId, owner } = seed.team;
  administrator = seed.team.administrator;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  await joinWorkspace(core, workspaceId, owner, administrator);
  const current = await agentDocument(core);
  const sandbox = {
    ...(current.document.sandbox as Record<string, unknown>),
    network: (
      (current.document.sandbox as { network: Array<{ id: string; rules: unknown }> }).network ?? []
    ).map((grant) => (grant.id === GRANT ? { ...grant, rules: structuredClone(BEFORE) } : grant)),
  };
  await applyStandingConfig(
    core,
    administrator.session,
    AGENT_KEY,
    { ...current.document, sandbox },
    current,
    'Leave the Git read grant short of the Workspace repository.'
  );
  await attachRepository(core);
  await core.stop();
}, 180_000);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Attaches the repository to the Workspace, as an operator does. */
async function attachRepository(core: Core) {
  const { workspaceId } = seed.team;
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };
  const current = await readStandingConfig(core, administrator.session, key);
  await applyStandingConfig(
    core,
    administrator.session,
    key,
    {
      schemaVersion: 2,
      sources: [
        {
          id: 'workspace-repository',
          kind: 'git',
          displayName: 'example/widgets',
          status: 'active',
          access: 'read-write',
          sensitivity: 'public',
          allowedSlotKinds: ['worktree'],
          repository: { role: 'primary', worktreeMode: 'public-readonly' },
          locator: { kind: 'git', url: REPOSITORY, commit: 'a'.repeat(40) },
        },
      ],
    },
    current,
    'Attach the Workspace repository.'
  );
}

const makeExplanation = () => ({
  code: 'git_fetch_http_refused',
  stage: 'workspace_materialization',
  operation: 'git.fetch',
  dependency: 'git_remote',
  producer: 'worker-shim',
  observedAt: '2026-12-23T12:00:00.000Z',
  basis: 'direct_observation',
  subprocess: 'exit',
  httpStatus: 403,
  enforcement: 'unavailable',
  evidence: { availability: 'partial', outputTruncated: false },
});

/** A Task whose Worker did not start, because it could not fetch the repository. */
async function failedTask(
  core: Core,
  host: OutsideHost,
  workspaceId = seed.team.workspaceId,
  person = seed.team.owner
): Promise<WorkerTask> {
  const usual = host.answer;
  const expectedExplanation = makeExplanation();
  host.answer = (command) =>
    command.operation === 'session.open'
      ? {
          body: {
            reasonCode: 'dependency_failed',
            startupFailure: {
              stage: expectedExplanation.stage,
              reason: expectedExplanation.code,
              explanation: makeExplanation(),
            },
          },
          disposition: 'refused',
        }
      : undefined;
  const task = await startTask(core, workspaceId, person);
  expect((await endOfTask(core, host, task, person)).error).toMatchObject({
    explanation: expectedExplanation,
  });
  host.answer = usual;
  return task;
}

const readAgent: ModelStep = () => ({
  name: 'administration_configuration_read',
  arguments: { targetFamily: 'agent', agentId: WORKER_AGENT },
});
const repair =
  (failure: WorkerTask, over: object = {}): ModelStep =>
  ([read]) => ({
    name: 'administration_configuration_propose',
    arguments: {
      targetFamily: 'agent',
      targetId: WORKER_AGENT,
      expectedRevision: read.configuration.expectedRevision,
      ...(read.configuration.readSet !== undefined ? { readSet: read.configuration.readSet } : {}),
      failure,
      changes: { networkGrantId: GRANT, rules: structuredClone(AFTER) },
      ...over,
    },
  });
const dispatch =
  (requestId: string = randomUUID()): ModelStep =>
  ([, proposal]) => ({
    name: 'administration_configuration_dispatch',
    arguments: { candidate: proposal.candidate, requestId },
  });

const confirm = (
  core: Core,
  { candidate, confirmation }: Record<string, unknown>,
  requestId: string = randomUUID()
) =>
  core.call(
    'administration.configuration-apply',
    { candidate, confirmation },
    administrator.session,
    requestId
  );

/** A finite permission for the Assistant of the administrator to repair the read of one repository. */
const assignment = (over: {
  state?: string;
  validFrom?: string;
  notAfter?: string;
  paths?: string[];
}) => {
  const id = administrator.userId;
  const container = { owner: { kind: 'server' }, kind: 'agent', id: WORKER_AGENT };
  const hour = 3_600_000;
  return {
    id: 'widgets-git-read',
    kind: 'permission',
    state: over.state ?? 'active',
    author: { kind: 'human', id },
    authority: { kind: 'human', userId: id },
    authoredAt: new Date().toISOString(),
    scope: {
      subjects: [{ kind: 'human', id }],
      actions: ['administration.configuration.apply'],
      resources: [{ kind: 'container', container }],
    },
    lifetime: {
      anchor: container,
      notAfter: over.notAfter ?? new Date(Date.now() + hour).toISOString(),
    },
    effect: 'allow',
    grant: {
      kind: 'worker-git-read-maintenance',
      networkGrantId: GRANT,
      host: 'github.com',
      port: 443,
      protocol: 'rest',
      repositoryPaths: over.paths ?? ['/example/widgets.git'],
      binaries: ['/usr/bin/git'],
      validFrom: over.validFrom ?? new Date(Date.now() - hour).toISOString(),
    },
  };
};
type Assignment = Parameters<typeof assignment>[0];

/** A change of the Server Policy that sets what the Assistant may repair, ready for the administrator to confirm. */
function proposeAssignment(core: Core, over: Assignment = {}) {
  const statement = assignment(over);
  return proposePolicy(core, provider, administrator, (document) => ({
    ...document,
    statements: [
      ...document.statements.filter(({ id }: { id: string }) => id !== statement.id),
      statement,
    ],
  }));
}

/** An administrator changes what the Assistant may repair. */
async function assign(core: Core, over: Assignment = {}) {
  expect(ok(await confirm(core, await proposeAssignment(core, over)))).toMatchObject({
    persisted: true,
    reload: 'applied',
  });
}

/** What the conversation shows about the changes that it prepared, in the order in which they came. */
async function shown(core: Core, place: { workspaceId: string; threadId: string }) {
  const { workspaceId, threadId } = place;
  const { session } = administrator;
  const { items } = ok(await core.call('thread.items', { workspaceId, threadId }, session));
  return Promise.all(
    items
      .filter(({ type }: { type: string }) => type === 'artifact-reference')
      .map(async ({ artifactId }: { artifactId: string }) => {
        const artifact = ok(await core.call('artifact.read', { workspaceId, artifactId }, session));
        return JSON.parse(artifact.content.body);
      })
  );
}

const decisions = async (core: Core) =>
  ok(
    await core.call('permission.server-list', {}, administrator.session)
  ).permissionDecisions.filter(
    ({ action }: { action: string }) => action === 'administration.configuration.apply'
  );

/** The Audit events that say that a write of this request started. */
async function startsOf(core: Core, requestId: string) {
  const { auditEvents } = ok(
    await core.call('audit.server-list', { limit: 100 }, administrator.session)
  );
  return auditEvents.filter(({ summary }: { summary: string }) => summary.includes(requestId));
}

/** The rules that the next Worker of the Workspace gets for a Git read. */
async function rulesOfNextWorker(core: Core, host: OutsideHost) {
  const { workspaceId, owner } = seed.team;
  const task = await startTask(core, workspaceId, owner);
  expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  const turn = await workerTurn(host, task);
  return turn.package.policy.network.rules.find(({ id }: { id: string }) => id === GRANT);
}

describe('a repair of the Git read of a Worker', () => {
  it('is applied when a person confirms it, and changes nothing else', async () => {
    const { core, host } = await openWorkers(seed);
    const before = structuredClone((await agentDocument(core)).document);
    const expectedRules = expectedRepairedRules(before);
    const failure = await failedTask(core, host);
    const { results, ...place } = await administer(core, provider, administrator, [
      readAgent,
      repair(failure),
    ]);
    const [, proposal] = results;
    expect(proposal.preview).toMatchObject({
      targetFamily: 'agent',
      targetId: WORKER_AGENT,
      failure,
      before: { networkGrantId: GRANT, rules: BEFORE },
      after: { networkGrantId: GRANT, rules: expectedRules },
    });
    expect((await agentDocument(core)).document).toEqual(before);

    const applied = ok(await confirm(core, proposal));
    expect(applied).toMatchObject({ persisted: true, reload: 'applied' });
    expect(await shown(core, place)).toEqual([proposal.preview, applied]);
    const after = (await agentDocument(core)).document;
    const expected = structuredClone(before) as {
      sandbox: { network: Array<{ id: string; rules: unknown }> };
    };
    expected.sandbox.network.find(({ id }) => id === GRANT)!.rules = expectedRules;
    expect(after).toEqual(expected);

    expect(await rulesOfNextWorker(core, host)).toMatchObject({ rules: expectedRules });
    await host.disconnect();
    await core.stop();
  }, 180_000);

  it('is applied by the Assistant while the Server Policy allows it, once', async () => {
    const { core, host } = await openWorkers(seed);
    const before = structuredClone((await agentDocument(core)).document);
    const expectedRules = expectedRepairedRules(before);
    await assign(core);
    const failure = await failedTask(core, host);
    const requestId = randomUUID();
    const { results, ...place } = await administer(core, provider, administrator, [
      readAgent,
      repair(failure),
      dispatch(requestId),
      dispatch(requestId),
    ]);
    const [, proposal, applied, again] = results;
    expect(applied).toMatchObject({ candidate: proposal.candidate, persisted: true });
    expect(again).toEqual(applied);
    expect(await startsOf(core, requestId)).toHaveLength(1);
    expect(await shown(core, place)).toEqual([proposal.preview, applied]);
    const { rules } = (
      (await agentDocument(core)).document.sandbox as {
        network: Array<{ id: string; rules: unknown }>;
      }
    ).network.find(({ id }) => id === GRANT)!;
    expect(rules).toEqual(expectedRules);
    expect(await rulesOfNextWorker(core, host)).toMatchObject({ rules: expectedRules });
    expect(await decisions(core)).toMatchObject([{ result: 'allow' }]);
    await host.disconnect();
    await core.stop();
  }, 180_000);

  it('is not applied by the Assistant on any other permission, and a person can still confirm it', async () => {
    const { core, host } = await openWorkers(seed);
    const before = (await agentDocument(core)).document;
    const failure = await failedTask(core, host);
    const past = new Date(Date.now() - 60_000).toISOString();
    const later = new Date(Date.now() + 1_800_000).toISOString();
    const permissions: (Assignment | null)[] = [
      null,
      { state: 'inactive' },
      { notAfter: past },
      { validFrom: later },
      { paths: ['/example/gadgets.git'] },
    ];
    let proposal: Record<string, unknown> = {};
    for (const permission of permissions) {
      if (permission) await assign(core, permission);
      const { results, ...place } = await administer(core, provider, administrator, [
        readAgent,
        repair(failure),
        dispatch(),
      ]);
      expect(results[2], JSON.stringify(permission)).toMatchObject({
        code: 'configuration_delegation_required',
      });
      proposal = results[1];
      expect(await shown(core, place)).toEqual([proposal.preview]);
      expect((await agentDocument(core)).document).toEqual(before);
    }
    expect((await decisions(core)).map(({ result }: { result: string }) => result)).toEqual(
      permissions.map(() => 'deny')
    );
    expect(ok(await confirm(core, proposal))).toMatchObject({ persisted: true });
    await host.disconnect();
    await core.stop();
  }, 180_000);

  it.each<[string, string, (core: Core) => Promise<() => Promise<unknown>>]>([
    [
      'the Server Policy took the permission back',
      'configuration_delegation_required',
      async (core) => {
        const withdrawal = await proposeAssignment(core, { state: 'inactive' });
        return async () => ok(await confirm(core, withdrawal));
      },
    ],
    [
      'the operator changed the Agent',
      'config_revision_conflict',
      async (core) => async () => {
        const current = await agentDocument(core);
        await applyStandingConfig(
          core,
          administrator.session,
          AGENT_KEY,
          { ...current.document, displayName: `${current.document.displayName} later` },
          current,
          'Change the Agent after the repair proposal.'
        );
      },
    ],
  ])(
    'is not applied by the Assistant when, after the proposal, %s',
    async (_what, code, prepare) => {
      const { core, host } = await openWorkers(seed);
      await assign(core);
      const change = await prepare(core);
      const failure = await failedTask(core, host);
      const requestId = randomUUID();
      let left = '';
      const { results, ...place } = await administer(core, provider, administrator, [
        readAgent,
        repair(failure),
        async (earlier) => {
          await change();
          left = JSON.stringify((await agentDocument(core)).document);
          return dispatch(requestId)(earlier);
        },
      ]);
      expect(results[2]).toMatchObject({ code });
      expect(JSON.stringify((await agentDocument(core)).document)).toBe(left);
      expect(await shown(core, place)).toEqual([results[1].preview]);
      expect(await startsOf(core, requestId)).toEqual([]);
      await host.disconnect();
      await core.stop();
    },
    180_000
  );

  it('is not applied when the administrator stops the conversation after the proposal', async () => {
    const { core, host } = await openWorkers(seed);
    await assign(core);
    const failure = await failedTask(core, host);
    const before = (await agentDocument(core)).document;
    const { workspaceId, threadId } = await administer(core, provider, administrator, []);
    const requestId = randomUUID();
    const { results } = await administer(
      core,
      provider,
      administrator,
      [
        readAgent,
        repair(failure),
        async (earlier) => {
          const { session } = administrator;
          const { items } = ok(await core.call('thread.items', { workspaceId, threadId }, session));
          const { turnId } = items.at(-1);
          ok(await core.call('turn.interrupt', { workspaceId, threadId, turnId }, session));
          return dispatch(requestId)(earlier);
        },
      ],
      threadId
    );
    expect((await agentDocument(core)).document).toEqual(before);
    expect(await shown(core, { workspaceId, threadId })).toEqual([results[1].preview]);
    expect(await startsOf(core, requestId)).toEqual([]);
    await host.disconnect();
    await core.stop();
  }, 180_000);

  it('is the only change that the Assistant applies without a person', async () => {
    const { core, host } = await openWorkers(seed);
    await assign(core);
    const providerBefore = structuredClone(
      (await readStandingConfig(core, administrator.session, PROVIDER_KEY)).document
    );
    const { results, ...place } = await administer(core, provider, administrator, [
      ...renameProvider('A clearer name'),
      dispatch(),
    ]);
    const [, proposal, refused] = results;
    expect(refused).toMatchObject({ code: 'configuration_delegation_required' });
    expect((await readStandingConfig(core, administrator.session, PROVIDER_KEY)).document).toEqual(
      providerBefore
    );
    expect(await shown(core, place)).toEqual([proposal.preview]);
    expect(ok(await confirm(core, proposal))).toMatchObject({ persisted: true });
    expect(
      (await readStandingConfig(core, administrator.session, PROVIDER_KEY)).document
    ).toMatchObject({ displayName: 'A clearer name' });
    await host.disconnect();
    await core.stop();
  }, 180_000);

  it('needs a Turn that shows that this Agent could not fetch this one repository', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const failure = await failedTask(core, host);
    const finished = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, finished, owner)).toMatchObject({ status: 'completed' });
    const create = async ({ session }: Person): Promise<string> =>
      ok(await core.call('workspace.create', { name: 'Mine' }, session)).id;
    // This Worker has no repository, and the administrator may not read the other Workspace.
    const without = await failedTask(core, host, await create(administrator), administrator);
    const hidden = await failedTask(core, host, await create(owner), owner);
    const mixed = { ...failure, turnId: finished.turnId };
    const unproved = [finished, mixed, without, hidden];
    const [get, post] = gitRead('/example/widgets.git');
    const outOfScope = [
      { networkGrantId: 'github-rest-read', rules: AFTER },
      { networkGrantId: GRANT, rules: BEFORE },
      { networkGrantId: GRANT, rules: [...gitRead('/example/tools.git'), ...OTHERS] },
      { networkGrantId: GRANT, rules: [...gitRead('/example/tools.git'), ...AFTER] },
      { networkGrantId: GRANT, rules: [...gitRead('/**'), ...OTHERS] },
      { networkGrantId: GRANT, rules: [get, ...OTHERS] },
      { networkGrantId: GRANT, rules: [get, post, OTHER_READ] },
      { networkGrantId: GRANT, rules: [get, post, ...gitRead('/example/gadgets.git')] },
      { networkGrantId: GRANT, rules: [...AFTER, { method: 'GET', path: '/example/more' }] },
      {
        networkGrantId: GRANT,
        rules: [...AFTER, { method: 'POST', path: '/example/widgets.git/git-receive-pack' }],
      },
    ];
    const { results, ...place } = await administer(core, provider, administrator, [
      readAgent,
      ...unproved.map((turn) => repair(turn)),
      ...outOfScope.map((changes) => repair(failure, { changes })),
    ]);
    const codes = results.slice(1).map(({ code }) => code);
    expect(codes.slice(0, unproved.length)).toEqual(
      unproved.map(() => 'configuration_failure_unproved')
    );
    for (const [index, code] of codes.slice(unproved.length).entries())
      expect(code, JSON.stringify(outOfScope[index])).toMatch(
        /^configuration_(git_read_scope|request)_rejected$/
      );
    expect(codes).toHaveLength(unproved.length + outOfScope.length);
    expect(await shown(core, place)).toEqual([]);
    await host.disconnect();
    await core.stop();
  }, 180_000);
});
